# Changelog

## [1.2.2](https://github.com/codewithagents/openapi-zod-ts/compare/api-errors-v1.2.1...api-errors-v1.2.2) (2026-12-18)


### Bug Fixes

* **api-errors:** preserve JSON:API titles when detail is absent ([#481](https://github.com/codewithagents/openapi-zod-ts/issues/481)) ([d50f974](https://github.com/codewithagents/openapi-zod-ts/commit/d50f974dbb6b6a8823525a6feda97ee5435c14b7))

## [1.2.1](https://github.com/codewithagents/openapi-zod-ts/compare/api-errors-v1.2.0...api-errors-v1.2.1) (2026-11-03)


### Bug Fixes

* **deps:** update all dependencies to latest ([#444](https://github.com/codewithagents/openapi-zod-ts/issues/444)) ([38de74e](https://github.com/codewithagents/openapi-zod-ts/commit/38de74ebf2836542b2fbe04f0d99f7b236d8fdf7))

## [1.2.0](https://github.com/codewithagents/openapi-zod-ts/compare/api-errors-v1.1.0...api-errors-v1.2.0) (2026-06-15)


### Features

* **api-errors:** Zod flatten + GraphQL parsers, Formik/TanStack/vanilla adapters ([#295](https://github.com/codewithagents/openapi-zod-ts/issues/295)) ([65fb88b](https://github.com/codewithagents/openapi-zod-ts/commit/65fb88ba44fdd3e2e7a6aa04169aefb63e049a64))

## [1.1.0](https://github.com/codewithagents/openapi-zod-ts/compare/api-errors-v1.0.6...api-errors-v1.1.0) (2026-06-01)


### Features

* **api-errors:** support violations/invalid-params/JSON:API/Laravel shapes + matched signal, global errors, message resolver ([#187](https://github.com/codewithagents/openapi-zod-ts/issues/187)) ([#226](https://github.com/codewithagents/openapi-zod-ts/issues/226)) ([2af2cb1](https://github.com/codewithagents/openapi-zod-ts/commit/2af2cb16cbccc90046c2077d176fe1b5a2944e76))

## [1.0.6](https://github.com/codewithagents/openapi-zod-ts/compare/api-errors-v1.0.5...api-errors-v1.0.6) (2026-05-31)


### Bug Fixes

* **security:** reject prototype-pollution field paths in api-errors ([#170](https://github.com/codewithagents/openapi-zod-ts/issues/170)) ([a83e30a](https://github.com/codewithagents/openapi-zod-ts/commit/a83e30a6c2432a4a957c1dbd5c4ed26a5925f59e))

## [1.0.5](https://github.com/codewithagents/openapi-zod-ts/compare/api-errors-v1.0.4...api-errors-v1.0.5) (2026-05-31)


### Bug Fixes

* add consistent package metadata (homepage, bugs, author) across all packages ([#166](https://github.com/codewithagents/openapi-zod-ts/issues/166)) ([dc2c1d3](https://github.com/codewithagents/openapi-zod-ts/commit/dc2c1d327e87dabbe07450a1664ba6158aff82de))

## [1.0.4](https://github.com/codewithagents/openapi-ts/compare/api-errors-v1.0.3...api-errors-v1.0.4) (2026-05-30)


### Bug Fixes

* **api-errors:** add homepage and bugs metadata after repo rename ([#163](https://github.com/codewithagents/openapi-ts/issues/163)) ([5db2b7c](https://github.com/codewithagents/openapi-ts/commit/5db2b7c35aedb74b21faa7abc21e1b0f1640e474))

## [1.0.3](https://github.com/codewithagents/glue/compare/api-errors-v1.0.2...api-errors-v1.0.3) (2026-05-29)


### Bug Fixes

* **coverage:** use lcov projectRoot option to emit repo-relative SF paths ([8cefc4f](https://github.com/codewithagents/glue/commit/8cefc4fa39755c923b97c0938ccec72b3fe3768f))

## [1.0.2](https://github.com/codewithagents/glue/compare/api-errors-v1.0.1...api-errors-v1.0.2) (2026-05-26)


### Bug Fixes

* **api-errors:** bump vitest to v4 to fix Codecov coverage reporting ([#111](https://github.com/codewithagents/glue/issues/111)) ([7fab3ea](https://github.com/codewithagents/glue/commit/7fab3ea2bdc117cb579493a3b2be3f63c3ca41d3))

## [1.0.1](https://github.com/codewithagents/glue/compare/api-errors-v1.0.0...api-errors-v1.0.1) (2026-05-25)


### Bug Fixes

* CI path false positive, onSuccess spread, explicit server client signatures ([#73](https://github.com/codewithagents/glue/issues/73)) ([f21d93d](https://github.com/codewithagents/glue/commit/f21d93d63e57ed97380820788a3ed9ad75e4adc9))

## [1.0.0](https://github.com/codewithagents/glue/compare/api-errors-v0.5.0...api-errors-v1.0.0) (2026-05-24)


### ⚠ BREAKING CHANGES

* major version bump from 0.x — update your version range from ^0.x to ^1.0.0.

### Features

* promote api-errors and openapi-react-query to stable 1.0.0 ([#47](https://github.com/codewithagents/glue/issues/47)) ([075be06](https://github.com/codewithagents/glue/commit/075be063b4588080f94dc7f228ca8f30ea8aa5e8))

## [0.5.0](https://github.com/codewithagents/glue/compare/api-errors-v0.4.0...api-errors-v0.5.0) (2026-05-23)


### Features

* add integration package + ApiError body unwrapping + coverage cleanup ([#31](https://github.com/codewithagents/glue/issues/31)) ([f200c7b](https://github.com/codewithagents/glue/commit/f200c7b662f743c41699c177ce37ab1069404d52))

## [0.4.0](https://github.com/codewithagents/glue/compare/api-errors-v0.3.1...api-errors-v0.4.0) (2026-05-23)


### Features

* **api-errors:** add status filtering and RFC 9457 detail parsing ([#29](https://github.com/codewithagents/glue/issues/29)) ([8c295ad](https://github.com/codewithagents/glue/commit/8c295ad5d5ba5ac479e751646b258791ed9047e0))

## [0.3.1](https://github.com/codewithagents/glue/compare/api-errors-v0.3.0...api-errors-v0.3.1) (2026-05-23)


### Bug Fixes

* **openapi-gen:** add repository URL and executable bit for npm provenance ([#25](https://github.com/codewithagents/glue/issues/25)) ([53ce21d](https://github.com/codewithagents/glue/commit/53ce21d7d7c964ab49ec588378c12b5225f1b6a8))

## [0.3.0](https://github.com/codewithagents/glue/compare/api-errors-v0.2.0...api-errors-v0.3.0) (2026-05-23)


### Features

* Zod v4 schema bootstrap from OpenAPI spec ([#9](https://github.com/codewithagents/glue/issues/9)) ([132b571](https://github.com/codewithagents/glue/commit/132b5716a90784f14c6bd13aa607ec98b1d1a71b))

## [0.2.0](https://github.com/codewithagents/glue/compare/api-errors-v0.1.0...api-errors-v0.2.0) (2026-05-22)


### Features

* CI, release pipeline and api-errors tests ([#2](https://github.com/codewithagents/glue/issues/2)) ([095fbe2](https://github.com/codewithagents/glue/commit/095fbe2da92b96126fb6dd67e57103a3d1a0265e))
* initial monorepo scaffold with @codewithagents/api-errors ([154aa5b](https://github.com/codewithagents/glue/commit/154aa5b2274a9ba4158971b2cc0a345317616e85))


### Bug Fixes

* **api-errors:** skip null values in errors map, expand tests and docs ([#5](https://github.com/codewithagents/glue/issues/5)) ([05a429e](https://github.com/codewithagents/glue/commit/05a429e4cb4ba32e7e7fcc226980434998a3fe72))
* pass NPM_TOKEN explicitly for changesets token auth ([#3](https://github.com/codewithagents/glue/issues/3)) ([5f1740c](https://github.com/codewithagents/glue/commit/5f1740cd1c32b70d4133048157277ad46e695de5))
