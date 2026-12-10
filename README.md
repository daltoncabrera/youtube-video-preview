# YouTube Preview Popup 🎥

**A Chrome extension to preview YouTube videos without interruptions.**

## 💡 Why this project?

The main goal is to **improve the native YouTube preview experience**.

Although YouTube offers a basic preview when hovering, it is often limited. This project was born to offer a more robust solution: visualizing the full video, with sound and full control, **without needing to open it or lose the current window**.

It is a personal productivity tool designed to navigate more fluidly, avoiding opening unnecessary tabs and maintaining the context of your search.

## ✨ Main Features

*   **Three playback modes:** Native always-on-top Picture-in-Picture (default), a Zen popup window, or an embedded overlay.
    *   📏 **Resizable and Draggable:** Reposition the embedded overlay or choose a default size and position in settings.
    *   🔄 **Smart Update:** The embedded overlay updates its player when another video is selected.
*   **Queue and saved lists:** Insert next, append, reorder, sort, rename, and remove videos. Queue contents, lists, and the selected video are saved locally and shared across YouTube tabs.
    *   An open player keeps its own video and navigation position when another tab changes the saved selection. Adding from a list preserves the existing queue.
*   **Playback controls:** Previous/next, play/pause, shuffle, and repeat in Picture-in-Picture and embedded mode.
*   **Playlist import:** Thumbnail queue actions add the first video; **Add whole playlist to end** reads the available videos of an accessible, finite playlist. The dialog on an open playlist page imports its currently loaded entries.
*   **Smart Positioning:** Configure where you want the "Preview" button to appear (Top-Left, Top-Right, Center) to avoid conflicts with native YouTube buttons ("Watch Later", etc.).
*   **Zen Mode (Alternative):** Option to open the video in a native popup window without distractions (no comments, no sidebar, just video).
*   **Hosted player:** Uses this project's GitHub Pages page and YouTube's official embedded player. Videos that disallow embedding provide a link to open them on YouTube.

## 🛠️ Installation (Developer Mode)

1.  Clone or download this repository.
2.  Open Google Chrome and go to `chrome://extensions/`.
3.  Activate "Developer mode" (top right).
4.  Click on "Load unpacked".
5.  Select the `youtube_preview_popup` folder of this project.
6.  Ready! You will see the "Preview" button when hovering over any thumbnail on YouTube.

## ⚙️ Configuration

Click on the extension icon (the red eye 👁️) to access the options menu:

*   **Strategy:** Choose Picture-in-Picture (default), Zen Window, or Embedded Proxy Player. If Document Picture-in-Picture is unavailable or opening it is blocked, the extension falls back to an embedded overlay.
*   **Button Position:** Decide where the preview button appears on thumbnails.
*   **Default Size/Location:** Define the initial size and position of the floating player.
*   **Auto-Skip, Repeat, Shuffle, and Restore:** Configure playback and the prompt offered after reloading a page with PiP open.
*   **Clear queue when PiP closes:** Optionally empty the queue when closing PiP. Off by default; saved playlists are kept.

Manual resizing and dragging of the embedded overlay last until it is closed; those manual dimensions are not saved as defaults. PiP placement is managed by the browser.

## Development and QA

Node.js 20 or newer is required for the development checks. No npm dependencies need to be installed.

```sh
npm run check
npm test
```

The regression suite covers queue/list edits, concurrent tab writes, playback selection persistence, shuffle/repeat, popup recovery, and player commands/errors. Chrome and the YouTube player API are simulated in these tests. Native PiP, real playback, ads, and YouTube DOM compatibility still require a Chrome smoke test.

After changing extension files, reload the extension. It reconnects the Preview controls in open YouTube tabs. When upgrading from a version that requires a page refresh, a tab with active playback or text input offers a reload button. The hosted player changes under `docs/` also need to be published to your configured host before the extension uses them.

Keyboard navigation: focus a video card to reveal Preview, press Arrow Down on Preview to enter its dropdown, use Tab to move through actions, and Escape to close the dropdown.

## ☕ Buy me a Coffee

If you find this extension useful and want to support its development:

[![Donate with PayPal](https://img.shields.io/badge/Donate-PayPal-00457C?style=for-the-badge&logo=paypal&logoColor=white)](https://www.paypal.com/donate/?hosted_button_id=XM558AC2VE3Z6)

---

> **Note:** This project has been developed with the assistance of **Antigravity** (Google DeepMind).
