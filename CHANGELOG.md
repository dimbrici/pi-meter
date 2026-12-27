# Changelog

## [0.5.3](https://github.com/dimbrici/pi-meter/compare/v0.5.2...v0.5.3) (2026-12-27)


### Bug Fixes

* count every session's tokens in run totals ([#20](https://github.com/dimbrici/pi-meter/issues/20)) ([3c06243](https://github.com/dimbrici/pi-meter/commit/3c06243fed84754b6fc66467b355a19a6e34c907))

## [0.5.2](https://github.com/dimbrici/pi-meter/compare/v0.5.1...v0.5.2) (2026-12-26)


### Bug Fixes

* keep cost records from worktrees and stopped sessions ([#18](https://github.com/dimbrici/pi-meter/issues/18)) ([dae9a83](https://github.com/dimbrici/pi-meter/commit/dae9a8337b5611ef4ec66cf0cde8e424283ba412))

## [0.5.1](https://github.com/dimbrici/pi-meter/compare/v0.5.0...v0.5.1) (2026-12-25)


### Bug Fixes

* count compaction summary calls in spans and run totals ([#16](https://github.com/dimbrici/pi-meter/issues/16)) ([bfa93f8](https://github.com/dimbrici/pi-meter/commit/bfa93f89d266993639f1f3eb1511971c3c3fb1d4))

## [0.5.0](https://github.com/dimbrici/pi-meter/compare/v0.4.0...v0.5.0) (2026-12-22)


### Features

* send labels and run totals with every span request ([#14](https://github.com/dimbrici/pi-meter/issues/14)) ([1797d2d](https://github.com/dimbrici/pi-meter/commit/1797d2de559138d7278e0547b2b35b724952bddc))

## [0.4.0](https://github.com/dimbrici/pi-meter/compare/v0.3.0...v0.4.0) (2026-12-19)


### Features

* let a trial runner open a trial and resend saved spans ([#11](https://github.com/dimbrici/pi-meter/issues/11)) ([4eee8d3](https://github.com/dimbrici/pi-meter/commit/4eee8d3269d0263ebf757770e3d47b23246c2007))
* read run settings from a pi-meter.json file ([#13](https://github.com/dimbrici/pi-meter/issues/13)) ([8998aa4](https://github.com/dimbrici/pi-meter/commit/8998aa4dd9d691272667814b9ebd3517c2d6991f))

## [0.3.0](https://github.com/dimbrici/pi-meter/compare/v0.2.0...v0.3.0) (2026-12-18)


### Features

* opt-in step spans for where a session's time goes ([#7](https://github.com/dimbrici/pi-meter/issues/7)) ([c5bd6ac](https://github.com/dimbrici/pi-meter/commit/c5bd6ac09d5275b0faa75f487eab0c5cd1385914))
* send step spans as OpenTelemetry, to an endpoint or a file ([#10](https://github.com/dimbrici/pi-meter/issues/10)) ([631e07a](https://github.com/dimbrici/pi-meter/commit/631e07af4d0b9f613338b224295404fd1fd31b7b))

## [0.2.0](https://github.com/dimbrici/pi-meter/compare/v0.1.0...v0.2.0) (2026-12-14)


### ⚠ BREAKING CHANGES

* record files are no longer named after a herdr agent. The name is the pi session name, or session-<id> without one.

### Features

* name records by pi's session name ([#5](https://github.com/dimbrici/pi-meter/issues/5)) ([132eda9](https://github.com/dimbrici/pi-meter/commit/132eda9e5410d5ee53adbb07f4838784e39bcf0e))

## 0.1.0 (2026-12-14)


### Features

* record what every pi session costs ([#1](https://github.com/dimbrici/pi-meter/issues/1)) ([b0b4fe5](https://github.com/dimbrici/pi-meter/commit/b0b4fe580d00e60c5d0e5b9a4273b81ab540face))
