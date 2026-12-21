# Changelog

## [0.3.2](https://github.com/codewithagents/openapi-zod-ts/compare/openapi-msw-v0.3.1...openapi-msw-v0.3.2) (2026-12-21)


### Bug Fixes

* **openapi-msw:** ignore default and wildcard responses when selecting success mocks ([#482](https://github.com/codewithagents/openapi-zod-ts/issues/482)) ([4fcdda2](https://github.com/codewithagents/openapi-zod-ts/commit/4fcdda252fb1776a20a8030711f0f76d3adf81fa))

## [0.3.1](https://github.com/codewithagents/openapi-zod-ts/compare/openapi-msw-v0.3.0...openapi-msw-v0.3.1) (2026-11-17)


### Bug Fixes

* **deps:** update dependencies to latest ([#454](https://github.com/codewithagents/openapi-zod-ts/issues/454)) ([3b12607](https://github.com/codewithagents/openapi-zod-ts/commit/3b126070349d8ba75e2c6e465b7893093cee4f28))

## [0.3.0](https://github.com/codewithagents/openapi-zod-ts/compare/openapi-msw-v0.2.2...openapi-msw-v0.3.0) (2026-11-03)


### Features

* **openapi-msw:** emit per-schema fixture builders ([bfc1ef5](https://github.com/codewithagents/openapi-zod-ts/commit/bfc1ef5f89859e88425d29304fd2ed4a557c8525))


### Bug Fixes

* **openapi-msw:** anchor handler paths to an origin so they match in Node ([bfc1ef5](https://github.com/codewithagents/openapi-zod-ts/commit/bfc1ef5f89859e88425d29304fd2ed4a557c8525))
* **openapi-msw:** escape spec-derived literals fully in generated code ([bfc1ef5](https://github.com/codewithagents/openapi-zod-ts/commit/bfc1ef5f89859e88425d29304fd2ed4a557c8525))

## [0.2.2](https://github.com/codewithagents/openapi-zod-ts/compare/openapi-msw-v0.2.1...openapi-msw-v0.2.2) (2026-11-03)


### Bug Fixes

* **deps:** update all dependencies to latest ([#444](https://github.com/codewithagents/openapi-zod-ts/issues/444)) ([38de74e](https://github.com/codewithagents/openapi-zod-ts/commit/38de74ebf2836542b2fbe04f0d99f7b236d8fdf7))

## [0.2.1](https://github.com/codewithagents/openapi-zod-ts/compare/openapi-msw-v0.2.0...openapi-msw-v0.2.1) (2026-06-21)


### Performance Improvements

* **ci:** carve the 128-spec compat matrix off the required gate, parallelize coverage ([#352](https://github.com/codewithagents/openapi-zod-ts/issues/352)) ([939ea00](https://github.com/codewithagents/openapi-zod-ts/commit/939ea0025e190c42e45c05f3c298d68adc014a60))

## [0.2.0](https://github.com/codewithagents/openapi-zod-ts/compare/openapi-msw-v0.1.0...openapi-msw-v0.2.0) (2026-06-10)


### Features

* **config:** multi-spec projects array drives N generations from one file ([#238](https://github.com/codewithagents/openapi-zod-ts/issues/238)) ([#288](https://github.com/codewithagents/openapi-zod-ts/issues/288)) ([aab136b](https://github.com/codewithagents/openapi-zod-ts/commit/aab136b6e20972dd51528f55b7ec5aecfc57b34f))

## 0.1.0 (2026-06-05)

Initial release. Generates MSW v2 HTTP handlers with seeded Faker mock data from OpenAPI 3.1 specs.
