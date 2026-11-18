# YouTube Embed Host

This is a minimalist project designed to serve as a "Playback Proxy" for the **Youtube Preview Popup** extension.

## What is it for?
Hosting this page outside the extension gives YouTube's official embedded player a normal website context. It does not override a video's embedding restrictions; restricted or unavailable videos show a link to open the current video on YouTube.

## How to use it

### 1. Deployment (Recommended Option: Vercel/Netlify)
It's free and takes 1 minute.

1.  Upload this folder to GitHub (or drag it to the Netlify dashboard).
2.  Get the public URL (e.g. `https://my-youtube-proxy.vercel.app`).

### 2. Extension Configuration
1.  Open the settings of the **Youtube Preview Popup** extension.
2.  Select the **"Embedded Proxy Player"** strategy.
3.  In the "Proxy Server URL" field, paste your URL followed by `?v=`.
    *   **Example:** `https://my-youtube-proxy.vercel.app/?v=`
    *   **Note:** It is important that it ends in `?v=` or `/?v=` so that the extension adds the video ID afterwards.

## Structure
*   `index.html`: Contains the logic to read the `?v=VIDEO_ID` parameter and render the YouTube iframe with the correct permissions.

## Testing
You can test that it works by visiting:
`https://YOUR-DOMAIN.com/?v=dQw4w9WgXcQ`
(The player attempts autoplay; browser autoplay restrictions may require a click.)

Run `npm test` from the repository root for player command-order and error-recovery regression tests. These tests simulate YouTube's API, including its replacement of the player target with an iframe. Publish changes in this folder to the configured player host before testing them through the extension.
