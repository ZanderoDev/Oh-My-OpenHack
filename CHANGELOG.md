# Changelog

All notable changes to **Oh My OpenHack** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Oh My OpenHack is a fork of [OpenHack](https://github.com/openhackai/OpenHack).
The versions below refer to Oh My OpenHack releases, independently of upstream
OpenHack's version numbers.

## [Unreleased]

### Added

- Gold version label beside the dashboard power button.

### Changed

- Smooth 280ms sidebar collapse and expand transitions.
- Synchronized sidebar and main panel movement.
- Subtle navigation label fade with reduced-motion support.

## [1.0.2.b2] - 2026-12-25

### Added

- Conditional ACTP guidance in source-review and dashboard chat system prompts. The original prompts remain unchanged when ACTP is disabled.
- Consistent ACTP guidance across the API provider adapters and subscription adapter.
- Regression tests for cancellation before gateway launch and tool-free Chat Completions passes.

### Fixed

- Preserve structured gateway failure information where available.
- Enforce tool-free passes in Chat Completions.
- Propagate cancellation to the local gateway and bound subprocess output.
- Reduce inheritance of provider credentials by the gateway subprocess.
- Correct the JSON-RPC newline delimiter to restore gateway communication.

### Validation

- 313 tests passed across 45 files (4,301 assertions); TypeScript and production build passed.
- All local ACTP 1.2.4 simulation checks passed.
- Large-result payload reduced from 3,325 to 374 bytes in the simulation. Total token savings and live-provider compatibility are not yet established.
- Existing Vite chunk-size and React compiler warnings remain.

## [1.0.2.b1] - 2026-12-24

### Added

- Initial experimental ACTP 1.2.4 gateway integration with the existing source tools.
- Experimental Local Project mode.

### Fixed

- Native gateway protocol compatibility and argument validation.
- Dashboard wizard scrolling.

## [1.0.1] - 2026-12-23

### Added

- **Meadow** pairs sunlit grass with a moonlit field and 18 fireflies. Select it once in Settings → Background. It follows the active theme and pauses for reduced motion or a hidden tab.
- Added the `omoph` launcher alongside `openhack` and a sidebar power button with a confirmation dialog for shutting down the local dashboard.
- Added pixel animations when Find opens and closes. The menu respects the system reduced-motion preference.
- Custom dashboard backgrounds in Settings, with support for local images and looping video wallpapers.
- Provider and model selection when resuming an unfinished source scan, without starting a new scan.
- CLI support for provider and model overrides when resuming a scan.
- Regression test coverage for resuming scans with a different model.

### Changed

- Styled “Oh My” in teal and “OpenHack” in gold across the sidebar, home page and status page in both themes.
- Updated the README with fork-specific build, update and shutdown instructions and an explanation of browser wallpaper storage.
- Animated Settings tabs, panels, and provider icons, with reduced-motion support.
- Resumed scans retain their saved provider and model unless explicitly overridden. Switching models does not change the global default provider or model.
- Restored the complete upstream README documentation while retaining the animated Oh My OpenHack dashboard preview.

### Fixed

- Fixed custom provider model lists on the new scan page by accepting URL-encoded provider IDs.
- Restored keyboard focus when reopening Find during its closing animation.
- Replaced manual model ID entry in the resume dialog with the existing OpenHack model dropdown, preserving the original UI styling.
- Model choices now follow the selected provider, including configured custom endpoints.
- Prevented the previous provider's model list from being displayed when switching providers; added loading, empty-list, and error feedback.

### Removed

- Removed the temporary model-switching patch file from the repository.

## [1.0.0] - 2026-12-21

First public Oh My OpenHack UI release, based on upstream OpenHack 2.1.1.

### Added

- Animated aurora background for the dashboard's dark theme.
- **Arctic Aurora** light theme with mint, ice-blue, and lavender accents.
- Colored, twinkling pixel stars in the main dashboard area.
- Animated sidebar icons and circular theme transitions.
- A 15-second animated dashboard preview and light/dark theme screenshots.

### Changed

- Updated the dashboard branding to **Oh My OpenHack**.
- Kept the sidebar and History area clear of distracting background effects.
- Refined the light-theme aurora visibility and pixel-star appearance.
- Preserved the original OpenHack dashboard layout and core functionality.

### Accessibility

- Added support for system reduced-motion preferences, including a static background and instant theme transitions.

[Unreleased]: https://github.com/ZanderoDev/Oh-My-OpenHack/tree/beta
[1.0.2.b2]: https://github.com/ZanderoDev/Oh-My-OpenHack/compare/1.0.2.b1...beta
[1.0.2.b1]: https://github.com/ZanderoDev/Oh-My-OpenHack/releases/tag/1.0.2.b1
[1.0.1]: https://github.com/ZanderoDev/Oh-My-OpenHack/releases/tag/v1.0.1
[1.0.0]: https://github.com/ZanderoDev/Oh-My-OpenHack/releases/tag/v1.0.0
