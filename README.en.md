# muxue-meter

[日本語](README.md) | [简体中文](README.zh-CN.md) | **English**

A Claude Code mod: one line of usage stats above the prompt, plus a details panel.

```
opus-5-5 97.7 tok/s · Session $2.29 · Today $2.10 · Cache hit 97.65%   Hide  Brief  Detailed
```

- The "Hide / Brief / Detailed" switch at the right picks the view: Hide leaves only the speed and the session value in the footer under the prompt (a click brings the bar back; in the Desktop app it sits on a row of its own under the footer), Brief the one-line status bar, Detailed adds the details card below it
- Details panel (click "Detailed" or type `/meter`; it opens above the prompt, not in the sidebar): 1 / 7 / 30 days, filter by account, share by model, average TPS, daily value; tokens shown as K / M / B or exact values
- Quota estimate (in the details card): works back from how full the 5-hour and weekly limits are to how big they are, `quota ≈ API-equivalent value recorded since the window's first reading ÷ the points the fill rose since` (a figure appears once the rise is 5 points), shown as "Predicted 5h quota" and "Predicted Week quota"; worked out per account, one group per account. Until then the last estimate is shown. A CLI session whose `~/.claude.json` names another account than the one it really uses is told apart by its weekly reset time and counted under the right account
- The end of the status line shows the latest `atis-latch` value in the session's transcript: `atis none` when it is empty (in the UI language), its first 8 characters otherwise (4 when narrow); the Hide view's footer entry shows it too
- The status line and the details card adapt to the available width: everything when there is room, shorter forms when it gets narrow
- The UI comes in 10 languages; it follows the system language by default and can be switched from the top right of the details card
- Values are API-equivalent cost at API prices. The price table is `hooks/prices.js`; a GitHub Actions workflow checks it against the [official pricing page](https://platform.claude.com/docs/en/about-claude/pricing) every day and opens a pull request when something changed. A model missing from the table shows as "no price"; fast mode is billed at its official price; Haiku 5.5 requests whose prompt is over 100K tokens are billed at its higher tier and listed separately as `haiku-5-5@long`
- Cache writes are priced by how long they are kept: on a subscription, an hour for the main conversation and five minutes for subagents by default. The `promptCacheTtl` and `subagentPromptCacheTtl` settings and their environment variables are read automatically, and a change counts from the next request
- Records from before 0.7.11 priced every cache write at the five-minute rate; `node scripts/recount.mjs --write` recounts them from the transcripts on this machine
- Data is stored in `~/.claude/plugins/store/`, not in this repository. Each session writes only its own key, so parallel sessions never overwrite each other
- A power cut or crash can damage the data file, so the meter writes at most every 30 seconds and keeps two rotating backups in `~/.claude/muxue-meter-backup/`, refreshed every 30 minutes. If the file is damaged, the band says "Usage is not being saved" and the detailed view names the file to delete; once it is deleted, the meter restores itself from the backup within minutes
- Accounts are told apart by the first 8 characters of the SHA-256 of the account uuid (Desktop reads the `CLAUDE_CODE_ACCOUNT_UUID` environment variable, the CLI reads `~/.claude.json`, or `.claude.json` in `CLAUDE_CONFIG_DIR` when that is set); the uuid itself is never stored. So you can recognise an account, a masked email (e.g. `al…@example.com`) is stored; you can rename it
- On Desktop, switching accounts only affects sessions created afterwards

## Requirements

Claude Code's mods (function hooks) feature; developed and tested on v2.1.299. Works in the Desktop app's Code tab (adapted to its new footer layout of 2026-11) and in the CLI. WSL sessions are not supported.

Platforms: tested on real Windows hardware. macOS / Linux are covered by automated tests (with a simulated `$HOME`; CI runs on all three platforms) but **not yet tested on a real Mac**. If something breaks, please open an issue with a screenshot.

## Try it

```bash
git clone https://github.com/muxueliunian/muxue-meter.git
cd muxue-meter
claude --plugin-dir .
```

## Development

```bash
claude plugin validate .
```

```bash
claude plugin test .
```

Tests live in `tests/`; every case runs in both the terminal and the desktop UI.

## Updates

The plugin checks `plugin.json` on GitHub at most once every 6 hours (the result is shared by all sessions). When a new version is out, the status line shows `⬆ New version vX.Y.Z`. It only notifies and never updates itself; run this in the plugin folder:

```bash
git pull
```

Then run `/reload-plugins`. To turn the check off, set `UPDATE_URL` at the top of `hooks/register.js` to an empty string.

## Definitions

- Actual input = cache read + cache write + uncached input, i.e. what the model actually read
- Uncached input is the API's `input_tokens`: the part after the last cache breakpoint, usually only a few tokens per request in Claude Code
- Output includes thinking tokens

## Known limitations

- Only usage after installation is counted
- The quota estimate counts only the CLI / app usage this plugin recorded (claude.ai on the web and the like are not counted); quotas are measured at API prices, so the estimate drifts when the model mix changes
- A lifetime set in one subagent's own file (`experimental.cacheTtl`) cannot be read; the settings above are used
- TPS is `output_tokens ÷ (time from the first content chunk to the end of the response)`; requests that generate for under 0.2 s or under 20 tokens are not counted
- Before 0.4.0 the plugin was called `usage-panel`; old data is migrated automatically on first start
