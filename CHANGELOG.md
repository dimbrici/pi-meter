# Changelog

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
