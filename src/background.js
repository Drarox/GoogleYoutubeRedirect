// Track redirected tabs and their original Google URLs
const redirectedTabs = new Map();
// Track tabs that came back from YouTube to prevent re-redirect
const backNavigationTabs = new Set();

const urlFilter = [{ urlMatches: '.*google\.[a-z.]+\/search.*' }];

// Listen for video clicks on Google search
chrome.webNavigation.onReferenceFragmentUpdated.addListener(handleVideoClick, { url: urlFilter });
// Also listen for navigation events to catch new tabs
chrome.webNavigation.onBeforeNavigate.addListener(handleVideoClick, { url: urlFilter });

// Listen for tab updates to handle back navigation
chrome.tabs.onUpdated.addListener(handleTabUpdate);

// Clean up when tabs are closed
chrome.tabs.onRemoved.addListener((tabId) => {
  redirectedTabs.delete(tabId);
  backNavigationTabs.delete(tabId);
});

function extractVideoInfo(url) {
  if (!url) return null;

  if (url.includes('#fpstate=ive')) {
    const vidParam = new URL(url).hash.split('vid:')[1];
    if (vidParam) {
      return {
        videoId: vidParam,
        googleUrl: url.split('#fpstate=ive')[0]
      };
    }
  }

  const svMatch = url.match(/[#&]sv=([^&]+)/);
  if (svMatch) {
    const videoId = extractVideoIdFromSv(svMatch[1]);
    if (videoId) {
      return {
        videoId,
        googleUrl: url.split('#')[0]
      };
    }
  }

  return null;
}

function hasVideoFragment(url) {
  return Boolean(url && (url.includes('#fpstate=ive') || /[#&]sv=/.test(url)));
}

function extractVideoIdFromSv(svParam) {
  try {
    let base64 = svParam.replace(/-/g, '+').replace(/_/g, '/');
    while (base64.length % 4 !== 0) {
      base64 += '=';
    }
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }

    // Outer protobuf: find field 2 (wire type 2 = length-delimited)
    const innerBytes = findProtobufBytesField(bytes, 2);
    if (!innerBytes) return null;

    // Inner protobuf: find field 2 (wire type 2 = length-delimited) containing the YouTube video ID
    const idBytes = findProtobufBytesField(innerBytes, 2);
    if (!idBytes) return null;

    const videoId = new TextDecoder().decode(idBytes);
    return /^[A-Za-z0-9_-]{11}$/.test(videoId) ? videoId : null;
  } catch (e) {
    return null;
  }
}

function findProtobufBytesField(bytes, targetFieldNumber) {
  let offset = 0;
  while (offset < bytes.length) {
    const tagResult = readVarint(bytes, offset);
    if (!tagResult) return null;
    offset = tagResult.nextOffset;

    const fieldNumber = tagResult.value >>> 3;
    const wireType = tagResult.value & 0x07;

    if (wireType === 0) {
      const valResult = readVarint(bytes, offset);
      if (!valResult) return null;
      offset = valResult.nextOffset;
    } else if (wireType === 2) {
      const lenResult = readVarint(bytes, offset);
      if (!lenResult) return null;
      offset = lenResult.nextOffset;
      const end = offset + lenResult.value;
      if (end > bytes.length) return null;
      if (fieldNumber === targetFieldNumber) {
        return bytes.subarray(offset, end);
      }
      offset = end;
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      return null;
    }
  }
  return null;
}

function readVarint(bytes, offset) {
  let value = 0;
  let shift = 0;
  while (offset < bytes.length) {
    const byte = bytes[offset++];
    value |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return { value, nextOffset: offset };
    }
    shift += 7;
    if (shift > 35) return null;
  }
  return null;
}

function handleVideoClick(details) {
  const tabId = details.tabId;
  const url = details.url;

  const videoInfo = extractVideoInfo(url);
  if (videoInfo) {
    const youtubeUrl = "https://www.youtube.com/watch?v=" + videoInfo.videoId;
    const googleUrl = videoInfo.googleUrl;

    // Skip if we've already processed this tab (avoid double processing)
    if (redirectedTabs.has(tabId)) {
      return;
    }

    // Check user preferences
    chrome.storage.sync.get({
      autoRedirect: true
    }, (settings) => {
      // Skip if auto-redirect is disabled
      if (!settings.autoRedirect) {
        return;
      }

      // Store the original Google URL for this tab
      redirectedTabs.set(tabId, googleUrl);
      
      // Clear the back navigation flag since user is actively clicking a video
      backNavigationTabs.delete(tabId);

      // Redirect current tab
      chrome.tabs.get(tabId, (tab) => {
        if (chrome.runtime.lastError) return;
        
        chrome.tabs.update(tabId, {url: youtubeUrl});
      });
    });
  }
}

function handleTabUpdate(tabId, changeInfo, tab) {
  // Only process when URL changes
  if (!changeInfo.url) return;

  const url = changeInfo.url;
  
  // Don't interfere with new tabs that have a video fragment - let handleVideoClick handle them
  if (hasVideoFragment(url) && !redirectedTabs.has(tabId)) {
    // This is likely a new tab opening with a video URL, let handleVideoClick process it
    return;
  }
  
  // Check if user navigated back to Google from YouTube (only for tabs we've already redirected)
  if (isGoogleSearchUrl(url) && redirectedTabs.has(tabId)) {
    const originalGoogleUrl = redirectedTabs.get(tabId);
    
    // If they're coming back to Google with any fragment or parameter
    if (url.startsWith(originalGoogleUrl)) {
      // Clean up the redirect tracking
      redirectedTabs.delete(tabId);
      
      // Always redirect to the clean Google URL if there's any fragment
      if (url !== originalGoogleUrl) {
        chrome.tabs.update(tabId, {url: originalGoogleUrl});
      }
    }
  }
  
  // Handle the case where they come back with a video fragment directly (only for previously redirected tabs)
  if (hasVideoFragment(url) && redirectedTabs.has(tabId)) {
    const originalGoogleUrl = redirectedTabs.get(tabId);
    
    // Clean up the redirect tracking
    redirectedTabs.delete(tabId);
    
    // Redirect to clean Google URL
    chrome.tabs.update(tabId, {url: originalGoogleUrl});
  }
  
  // Clear back navigation flag when user successfully lands on clean Google page
  if (isGoogleSearchUrl(url) && !hasVideoFragment(url) && backNavigationTabs.has(tabId)) {
    // Small delay to ensure the page is stable before clearing the flag
    setTimeout(() => {
      backNavigationTabs.delete(tabId);
    }, 1000);
  }
  
  // Clean up tracking if user navigates to a completely different site
  if (!isGoogleSearchUrl(url) && !isYouTubeUrl(url)) {
    redirectedTabs.delete(tabId);
    backNavigationTabs.delete(tabId);
  }
}

function isGoogleSearchUrl(url) {
  return /https?:\/\/[^\/]*google\.[^\/]+\/search/.test(url);
}

function isYouTubeUrl(url) {
  return /https?:\/\/(www\.)?youtube\.com/.test(url);
}