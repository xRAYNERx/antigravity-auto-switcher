# Technical Patch Notes (vs v1.0.5)

## 1. Quota Parsing & Model Separation (`agpanel.js`, `ui.js`)
- **`parseQuota(obj)` (`agpanel.js`):**
  - Removed the strict `!/gemini/i.test(name)` filter that dropped all quota groups when `retrieveUserQuotaSummary` returned only `"Claude and GPT models"`.
  - Added fallback matching by `bucketId` (`-5h`, `-weekly`) in addition to `window`.
  - Separated parsed quotas into `Gemini Models` (`fiveh`, `weekly`, `hasGemini`) and non-Gemini groups (`claude: { fiveh, weekly }`).
- **Cache & Override Protection (`agpanel.js`):**
  - `tryOnlineQuotas(skipEmail)` skips overwriting the active account when `lsQuota()` (`lsOk === true`) succeeded, preventing external `directQuota` responses (which currently omit `Gemini Models`) from clobbering live Language Server Gemini quotas.
  - Inactive accounts without `hasGemini` no longer display `Claude` 100% quotas under the `Gemini` tab.
  - Added `refreshAll()` call immediately on daemon startup in `main()`.
- **UI Switcher (`ui.js`):**
  - Added compact `#modelbtn` toggle (`Gemini` / `Claude`) in `.head`, persisted in `localStorage` (`agp2-model`).
  - Updated `quotaOf(a)`, `compare(a, b)`, card meters, and collapsed pill (prefixed with `C · ` in Claude mode).

## 2. Deferred Auto-Switch & 10% Threshold (`agpanel.js`, `ui.js`)
- Raised `AUTO_THRESHOLD_5H` from `0.05` (5%) to `0.10` (10%) and `AUTO_CANDIDATE_MIN` from `0.10` to `0.15`.
- **Prompt Activity Detector (`ui.js`):**
  - Tracks active `window.fetch` calls to `LanguageServerService` (`SendUserCascadeMessage`, `StartCascade`, `HandleCascadeUserInteraction`) and visible Stop/Cancel buttons in the host DOM (`isPromptBusyNow()`), with a 1500 ms idle debounce before reporting `promptBusy: false`.
- **Deferred Switching (`agpanel.js`, `ui.js`):**
  - If quota hits the threshold while a prompt is running, `maybeAutoSwitch` defers `doSwitch` (preventing `Page.reload` from interrupting generation), sets `state.pendingSwitch`, and shows a warning banner with **«Переключить сейчас»** (`switchNow`) and **«Отмена»** (`cancelAutoSwitch`) buttons plus a yellow `⏳ смена` indicator on the collapsed pill.
  - Once `promptBusy` transitions to `false`, the deferred switch executes automatically.

## 3. Window Positioning, OAuth Account Add & Footer Controls (`agpanel.js`, `ui.js`)
- **Drag & Lock (`ui.js`):**
  - Added pointer drag-and-drop on `.head` (excluding buttons) and `.pill` (distinguishing click vs drag > 4 px), viewport clamping (`clampPos`), and `localStorage` persistence (`agp2-pos`).
  - Double-clicking `.title` resets to auto-docking.
  - Added `#lock` button (`agp2-locked`) to pin/unpin the overlay position.
- **Browser OAuth Account Add (`agpanel.js`, `ui.js`):**
  - Clicking `+` opens `.addmenu` with **«Войти через браузер»** (`addOAuth`) and **«Сохранить текущий из АГ»** (`add`).
  - `startOAuthAdd()` spins up a temporary `127.0.0.1` HTTP callback server, opens Google OAuth2 in the system browser (`rundll32.exe url.dll,FileProtocolHandler`) with Antigravity scopes, exchanges `code` for `refresh_token`, extracts email from `id_token` / `userinfo`, saves to `accounts.json`, and refreshes without signing out of the active account in AG.
- **Account Removal (`agpanel.js`, `ui.js`):**
  - Added hover trash button `.del` (`data-remove`) on each account row with a 10 s two-step confirmation (`pendingRemoveEmail`).
  - `remove` command deletes the account from `accounts.json`, `panel_cache.json`, `image_quota.json`, clears matching `pendingSwitch`, and refreshes the state.
- **Footer (`ui.js`, `agpanel.js`):**
  - Added `.foot` bar at the bottom of the card with **«Отключить программу»** (`quit`, cleanly shuts down OAuth server, destroys UI, removes `panel.pid`, exits process) on the left and **GitHub** (`openUrl` to `https://github.com/xRAYNERx/antigravity-auto-switcher`) on the right.

## 4. Optimizations & Bug Fixes (`agpanel.js`, `ui.js`, `stop_panel.vbs`)
- In-memory caching for `panel_cache.json` (`quotaCache`) with a single `saveCache()` after `Promise.all` in `tryOnlineQuotas()`.
- Added `refreshing` re-entrancy guard in `refreshAll()`, log rotation (`rotateLog()` at 512 KiB), `Cdp.send` timer cleanup and pending promise rejection on `ws.onclose`, `cdp` liveness check in `Page.loadEventFired`, HTTP port `80` default in `requestJson`, and case-insensitive `active` email matching.
- Escaped account emails/labels with `escapeHtml()` in `ui.js`, skipped `findPane()` DOM scans when `customPos` is active, and cleaned up intervals/listeners/`MutationObserver` + reset `__agSwitcherInstalled` in `destroy()`.
- Fixed `stop_panel.vbs` to look up `panel.pid` in `%APPDATA%\AntigravitySwitcher\panel.pid` (with local folder fallback).
