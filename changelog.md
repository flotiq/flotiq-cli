# CHANGELOG

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/) (you find TL;DR at the end of this change log),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]
### Added
* `flotiq csv-sync` - synchronize a Content Type with a CSV file (declarative column mapping, dry run, delete/update/append plan, verified backup before changes, `--restore`, stop on the first failed batch, `--matchBy` to match objects by a field other than `id`)

### Fixed
* `flotiq import` (and space synchronization) failed on content types with required relation fields - relations are now also removed from `required` until the definitions are restored #28286

## [3.0.1]
### Changed
* Dependencies update #28291

## [3.0.0]
### Removed
* Gatsby support in `flotiq start` - Gatsby starters are archived, `nextjs` is now the only supported (and default) framework
* `gatsby-cli` dependency, which pulled in packages with blocked build scripts (`lmdb`, `msgpackr-extract`, `unrs-resolver`) under pnpm
* unused dependencies: `form-data`, `node-fetch`, `ora`, `winston`

### Fixed
* added missing `glob` dependency - `flotiq export`/`import` failed with `The requested module 'glob' does not provide an export named 'default'` when a newer `glob` was hoisted (e.g. under pnpm)

## [2.13.0]
### Changed
* Rate limit retries and throttling now happen through interceptors. This way no api calls should fail due to 429 errors and media uploads can happen faster as first uploaded file doesn't trigger throttling.

## [2.12.2]
### Fixed
* possibility to put the flotiq api url into the importer handler also applies to media

## [2.12.1]
### Added
* possibility to put the flotiq api url into the importer handler args object

## [2.12.0]
### Added
* `--publish` option to import command to publish automatically objects with status public
* `--with-internal` option to export command to persist information about object status for publication in import

## [2.11.0]
### Added
* import/export plugin settings objects #26641

### Changed
* We've come out of BETA!


--------------------------------------------------------------------

All versions should have at least one of this sections:
* ### Added
* ### Changed
* ### Deprecated
* ### Removed
* ### Fixed
* ### Security

Name of the version should have semver and date of production build. We DO NOT copy commit messages as changes! Before building production you have to add release in GitLab with tag matching new semver and changelog in it's description. After production build changelog must be copied to new Flotiq blog post and to email to our users.
New unreleased features must be added in [Unreleased] section on top of the Change log.
