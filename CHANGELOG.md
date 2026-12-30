# Changelog

## [0.62.3](https://github.com/gordonkjlee/facthouse/compare/v0.62.2...v0.62.3) (2026-12-30)


### Performance

* **intelligence:** trim claude -p's fixed prompt and check the budget before every integrate batch ([#500](https://github.com/gordonkjlee/facthouse/issues/500)) ([5587149](https://github.com/gordonkjlee/facthouse/commit/5587149f614a2af4c70589f6b508733cc3428cdc))

## [0.62.2](https://github.com/gordonkjlee/facthouse/compare/v0.62.1...v0.62.2) (2026-12-30)


### Bug Fixes

* **intelligence:** integrate in committed batches so a backlog drains ([#497](https://github.com/gordonkjlee/facthouse/issues/497)) ([0002b6d](https://github.com/gordonkjlee/facthouse/commit/0002b6d5b63ada754836ba43568614fff8832014))

## [0.62.1](https://github.com/gordonkjlee/facthouse/compare/v0.62.0...v0.62.1) (2026-12-29)


### Bug Fixes

* **server:** say only what is true while the store is not ready yet ([#495](https://github.com/gordonkjlee/facthouse/issues/495)) ([cda6fbb](https://github.com/gordonkjlee/facthouse/commit/cda6fbb4319176af4852b63b8192d0fe26b61320))

## [0.62.0](https://github.com/gordonkjlee/facthouse/compare/v0.61.6...v0.62.0) (2026-12-29)


### Features

* **copy:** make the owner's line the lockup ([#493](https://github.com/gordonkjlee/facthouse/issues/493)) ([161ed4a](https://github.com/gordonkjlee/facthouse/commit/161ed4a95fb537011678585cb2ae3eea6f3f131b))


### Bug Fixes

* **deps:** take hono 4.13.28 for the Lambda adapter Host header advisory ([#489](https://github.com/gordonkjlee/facthouse/issues/489)) ([9934030](https://github.com/gordonkjlee/facthouse/commit/99340300ebc9f6d2d901d1de1c51cda9a34fa49f))
* **server:** say a busy store stays unavailable until the app restarts ([#491](https://github.com/gordonkjlee/facthouse/issues/491)) ([8af08b1](https://github.com/gordonkjlee/facthouse/commit/8af08b1bd1d4dd81c0203917f3f17bceb5414f8b))

## [0.61.6](https://github.com/gordonkjlee/facthouse/compare/v0.61.5...v0.61.6) (2026-12-27)


### Bug Fixes

* **intelligence:** split a multi-line host error a shorter prefix can land ([#485](https://github.com/gordonkjlee/facthouse/issues/485)) ([d99a13f](https://github.com/gordonkjlee/facthouse/commit/d99a13fbb4d957deb0ce28e9493106d8c880c30e))

## [0.61.5](https://github.com/gordonkjlee/facthouse/compare/v0.61.4...v0.61.5) (2026-12-26)


### Bug Fixes

* **intelligence:** name the extract fact item ([#484](https://github.com/gordonkjlee/facthouse/issues/484)) ([5b4620b](https://github.com/gordonkjlee/facthouse/commit/5b4620be48afa48abb65afd0120dad8e201b4c09))
* **merge:** stop cleanly on Ctrl+C before writing, and finish once writing ([#481](https://github.com/gordonkjlee/facthouse/issues/481)) ([e2ed2f2](https://github.com/gordonkjlee/facthouse/commit/e2ed2f2331da3a913cd879d9ee24090d7a9f4206))
* **search:** a domain argument names every stored spelling of that domain ([#478](https://github.com/gordonkjlee/facthouse/issues/478)) ([fa2bd72](https://github.com/gordonkjlee/facthouse/commit/fa2bd726f8d281ee7932320379a3a865be40701f))
* **store:** a NUL in an id, label or lookup names nothing and fails nothing ([#482](https://github.com/gordonkjlee/facthouse/issues/482)) ([bc98676](https://github.com/gordonkjlee/facthouse/commit/bc98676d008c7b34ae9f5a9335ade2728f91fe28))
* **store:** name and keep an upgrade's copy across a busy retry ([#483](https://github.com/gordonkjlee/facthouse/issues/483)) ([a2397cf](https://github.com/gordonkjlee/facthouse/commit/a2397cfe870cc288d43ac37eb5af0ea399c005d8))

## [0.61.4](https://github.com/gordonkjlee/facthouse/compare/v0.61.3...v0.61.4) (2026-12-24)


### Bug Fixes

* **db:** one definition of a busy store ([b9ed390](https://github.com/gordonkjlee/facthouse/commit/b9ed390514835dcad78806181efd310917a28cf9))
* **intelligence:** one domain whatever the Unicode spelling of its name ([#475](https://github.com/gordonkjlee/facthouse/issues/475)) ([a5a6b2d](https://github.com/gordonkjlee/facthouse/commit/a5a6b2dd2eaeecb445cfdd212feec719601d8e45))
* **store:** keep text with a NUL whole without it, on both engines ([#477](https://github.com/gordonkjlee/facthouse/issues/477)) ([f56c436](https://github.com/gordonkjlee/facthouse/commit/f56c436cbcc19cef53021644bacb2d78cbedd94e))

## [0.61.3](https://github.com/gordonkjlee/facthouse/compare/v0.61.2...v0.61.3) (2026-12-23)


### Bug Fixes

* **cli:** never print a form URL on a port browsers refuse ([#467](https://github.com/gordonkjlee/facthouse/issues/467)) ([0cfb540](https://github.com/gordonkjlee/facthouse/commit/0cfb5402f4a3ddf8a0b067d4da51a87b7e9db754))
* **intelligence:** a line with no conversation takes its place under the extract cap ([#468](https://github.com/gordonkjlee/facthouse/issues/468)) ([235b248](https://github.com/gordonkjlee/facthouse/commit/235b2486b09e5c53d51ca98a8a3cd2fb4b7287f0))
* **intelligence:** store a domain hint only as the domain rule allows ([#470](https://github.com/gordonkjlee/facthouse/issues/470)) ([d59028b](https://github.com/gordonkjlee/facthouse/commit/d59028b1f2078dc209c3ca04f9fe64f0b46e7d4b))
* **server:** a failed session start is retried by the next save, and every tool says why there is no session ([#471](https://github.com/gordonkjlee/facthouse/issues/471)) ([a7602c5](https://github.com/gordonkjlee/facthouse/commit/a7602c5cd8bb6e9ff92a6a83286c02d78cb89aad))
* **server:** leave cleanly on Ctrl+C or a broken pipe, and stop every run in flight ([#472](https://github.com/gordonkjlee/facthouse/issues/472)) ([b37ac6a](https://github.com/gordonkjlee/facthouse/commit/b37ac6a8373ca55641e9783b569f226e90c179e0))

## [0.61.2](https://github.com/gordonkjlee/facthouse/compare/v0.61.1...v0.61.2) (2026-12-23)


### Bug Fixes

* **intelligence:** an unknown supersede basis keeps the fact, and a stated keep is recorded ([#465](https://github.com/gordonkjlee/facthouse/issues/465)) ([48bb74c](https://github.com/gordonkjlee/facthouse/commit/48bb74ca6d11985dec5c4d7327f29b8845a6dcc9))
* **scheduler:** run a threshold when enough lines wait, on every store engine ([#462](https://github.com/gordonkjlee/facthouse/issues/462)) ([0b9923e](https://github.com/gordonkjlee/facthouse/commit/0b9923e3ae431e8093fde66505d74b570e45c515))
* **server:** start nothing when the client closes; retire the exit moment ([#464](https://github.com/gordonkjlee/facthouse/issues/464)) ([4f88839](https://github.com/gordonkjlee/facthouse/commit/4f88839af20496dfb140caac651f5d39a2b2a253))

## [0.61.1](https://github.com/gordonkjlee/facthouse/compare/v0.61.0...v0.61.1) (2026-12-22)


### Bug Fixes

* **intelligence:** check local model stage replies before they reach the store ([#460](https://github.com/gordonkjlee/facthouse/issues/460)) ([a88dceb](https://github.com/gordonkjlee/facthouse/commit/a88dcebd16a9497b8aed32d7682de38be4446685))
* **scheduler:** keep refused and gated moments out of the run slot ([#458](https://github.com/gordonkjlee/facthouse/issues/458)) ([ddba0d5](https://github.com/gordonkjlee/facthouse/commit/ddba0d58ac60fe6c4fd3586800631988d0a70206))
* **store:** decide the upgrade notice, start line and copy inside the step lock ([#461](https://github.com/gordonkjlee/facthouse/issues/461)) ([614f3c7](https://github.com/gordonkjlee/facthouse/commit/614f3c7318a1c5533afe5045de9ac49b79880693))

## [0.61.0](https://github.com/gordonkjlee/facthouse/compare/v0.60.3...v0.61.0) (2026-12-22)


### Features

* **consolidate:** let one run extract while another integrates ([#456](https://github.com/gordonkjlee/facthouse/issues/456)) ([f43d08b](https://github.com/gordonkjlee/facthouse/commit/f43d08bd40d92bc119ee88cafbf1ed348a53c808))

## [0.60.3](https://github.com/gordonkjlee/facthouse/compare/v0.60.2...v0.60.3) (2026-12-22)


### Bug Fixes

* **intelligence:** send local classify and entities in groups of 10, stop a dead host, and say when the rules answered ([#455](https://github.com/gordonkjlee/facthouse/issues/455)) ([91f3b92](https://github.com/gordonkjlee/facthouse/commit/91f3b92acec73af8ee4426e3fcfb06bbc3d4e5fc))
* **intelligence:** skip entities a model returns without a usable name, type or relationship ([#454](https://github.com/gordonkjlee/facthouse/issues/454)) ([427b305](https://github.com/gordonkjlee/facthouse/commit/427b305203af076d548d2e2cc2f798d90dc02e49))
* **store:** start each upgrade record at the version the step found in the lock ([#452](https://github.com/gordonkjlee/facthouse/issues/452)) ([553bc74](https://github.com/gordonkjlee/facthouse/commit/553bc7471d03c767e0d8370da6b879b83e12ae1b))

## [0.60.2](https://github.com/gordonkjlee/facthouse/compare/v0.60.1...v0.60.2) (2026-12-22)


### Bug Fixes

* **spend:** each consolidation run owns its model spend, and the token budget sees it as calls finish ([#451](https://github.com/gordonkjlee/facthouse/issues/451)) ([d34cf26](https://github.com/gordonkjlee/facthouse/commit/d34cf268e4bbe440399a5047ce3c5f26d9b5c0e2))
* **store:** one owner per connection, so another caller's rollback cannot take a write with it ([#449](https://github.com/gordonkjlee/facthouse/issues/449)) ([77a9c56](https://github.com/gordonkjlee/facthouse/commit/77a9c56affc43619aa5cd8535148bf8aba767594))

## [0.60.1](https://github.com/gordonkjlee/facthouse/compare/v0.60.0...v0.60.1) (2026-12-17)


### Bug Fixes

* **publish:** wait until npm can resolve the new version; a failed smoke install fails loudly with a truthful issue ([#443](https://github.com/gordonkjlee/facthouse/issues/443)) ([0b2b62b](https://github.com/gordonkjlee/facthouse/commit/0b2b62b5849a7b804c84a9dbe075240b624858f1))
* **store:** the disk budget stops new lines early and keeps room to read, clean up and save facts ([#445](https://github.com/gordonkjlee/facthouse/issues/445)) ([7f63431](https://github.com/gordonkjlee/facthouse/commit/7f6343150d9dbd0a436dd7dffe2aec7c69823cc7))

## [0.60.0](https://github.com/gordonkjlee/facthouse/compare/v0.59.0...v0.60.0) (2026-12-16)


### ⚠ BREAKING CHANGES

* **store:** the store format moves to 37 (lines skipped by a history window are recorded in a new table). A Facthouse before 0.60.0 can still read a format-37 store but cannot change it, and it counts lines skipped by choice as waiting, so its stats and session briefing over-report the backlog (it reads none of them, because it cannot write).

### Bug Fixes

* **store:** a history window you choose stays chosen — skipped lines kept, never read ([#440](https://github.com/gordonkjlee/facthouse/issues/440)) ([71c2ab2](https://github.com/gordonkjlee/facthouse/commit/71c2ab283ba341b467049883be3f5a8ac12864d1))

## [0.59.0](https://github.com/gordonkjlee/facthouse/compare/v0.58.0...v0.59.0) (2026-12-15)


### Features

* **extract:** choose how much of each tool line extract reads (default: excerpts) ([#439](https://github.com/gordonkjlee/facthouse/issues/439)) ([18f769d](https://github.com/gordonkjlee/facthouse/commit/18f769de49ee197360954abc167424a188a8130d))


### Bug Fixes

* **cli:** one owner for what a run tells you afterwards — honest continue commands, refusals once ([#436](https://github.com/gordonkjlee/facthouse/issues/436)) ([ac6f806](https://github.com/gordonkjlee/facthouse/commit/ac6f8061353792b3bb18d206622c8faff1f946d6))
* **web:** init and settings pages save from a real browser; integrate model kept when named ([#438](https://github.com/gordonkjlee/facthouse/issues/438)) ([8d71eca](https://github.com/gordonkjlee/facthouse/commit/8d71eca6a30839078bdfb4213d83d4515fe27607))

## [0.58.0](https://github.com/gordonkjlee/facthouse/compare/v0.57.0...v0.58.0) (2026-12-15)


### Features

* **doctor:** local model and extract health; credentials never reach requests or output ([#435](https://github.com/gordonkjlee/facthouse/issues/435)) ([b39ea7a](https://github.com/gordonkjlee/facthouse/commit/b39ea7a0a2cf7d26a4e02e54284fbce72bf709dc))


### Bug Fixes

* **budget:** honest refusals — the right step, the true date, and no block from calls that never reached the model ([#434](https://github.com/gordonkjlee/facthouse/issues/434)) ([dcf1ea0](https://github.com/gordonkjlee/facthouse/commit/dcf1ea066801cc8d197ff794f3b921534fd84373))
* **merge:** a merge with nothing new leaves the target alone and says so truthfully ([#433](https://github.com/gordonkjlee/facthouse/issues/433)) ([02bdc0f](https://github.com/gordonkjlee/facthouse/commit/02bdc0fbd30493236ca1265a4bdbf27a28263a49))
* **stats:** re-reading only parked chunks does not raise the extract warning ([#425](https://github.com/gordonkjlee/facthouse/issues/425)) ([24a7189](https://github.com/gordonkjlee/facthouse/commit/24a718953e8bb1f430a43988c12b1176631830fa))
* **store:** wait for a busy store instead of failing with database is locked ([#432](https://github.com/gordonkjlee/facthouse/issues/432)) ([07e5bc1](https://github.com/gordonkjlee/facthouse/commit/07e5bc17afdadd7602a0851f4f23dd70acf6db83))

## [0.57.0](https://github.com/gordonkjlee/facthouse/compare/v0.56.0...v0.57.0) (2026-12-13)


### Features

* **init:** check the local model before using it ([#421](https://github.com/gordonkjlee/facthouse/issues/421)) ([af0f29b](https://github.com/gordonkjlee/facthouse/commit/af0f29bada5c903751e8b0e68981245e3dcf6d59))


### Bug Fixes

* **intelligence:** honest extract runs — give a paused conversation's unread lines back to --limit, say what was paused, one event summary per run ([fcde9cf](https://github.com/gordonkjlee/facthouse/commit/fcde9cf7d035b5677ecd9fe37d694dd29abf0df1))

## [0.56.0](https://github.com/gordonkjlee/facthouse/compare/v0.55.0...v0.56.0) (2026-12-13)


### Features

* **stats:** say when extract keeps failing, in stats, get_stats and the briefing ([#418](https://github.com/gordonkjlee/facthouse/issues/418)) ([22a2e67](https://github.com/gordonkjlee/facthouse/commit/22a2e6763639ec7ca7a4511f94efd42dbf3f9c71))

## [0.55.0](https://github.com/gordonkjlee/facthouse/compare/v0.54.0...v0.55.0) (2026-12-13)


### Features

* **cli:** merge another store into this one with import --from &lt;store&gt; ([#415](https://github.com/gordonkjlee/facthouse/issues/415)) ([85eb826](https://github.com/gordonkjlee/facthouse/commit/85eb8260b012c41f2626b26dc238cb65c2a74991))


### Bug Fixes

* **intelligence:** read one line that does not fit without its context, and re-read parked chunks once more ([#416](https://github.com/gordonkjlee/facthouse/issues/416)) ([36a1ac9](https://github.com/gordonkjlee/facthouse/commit/36a1ac90c6b4aacc23c4213a41df09bb0e1bb8c5))

## [0.54.0](https://github.com/gordonkjlee/facthouse/compare/v0.53.0...v0.54.0) (2026-12-13)


### Features

* **intelligence:** fit each HTTP extract call to the host's context window ([#413](https://github.com/gordonkjlee/facthouse/issues/413)) ([56c6868](https://github.com/gordonkjlee/facthouse/commit/56c6868cd8313509350834783b58361dcd741237))

## [0.53.0](https://github.com/gordonkjlee/facthouse/compare/v0.52.1...v0.53.0) (2026-12-13)


### Features

* **cli:** doctor reads the profiles a store copies, hooks, and the installed Facthouse ([#408](https://github.com/gordonkjlee/facthouse/issues/408)) ([f5d6378](https://github.com/gordonkjlee/facthouse/commit/f5d6378c0b2661166c9eb2e9678eccafb35b560f))
* **init:** offer configs that follow the installed Facthouse ([#409](https://github.com/gordonkjlee/facthouse/issues/409)) ([509558e](https://github.com/gordonkjlee/facthouse/commit/509558ec4b9c26226b6fbeb4c36f2b937d08f875))

## [0.52.1](https://github.com/gordonkjlee/facthouse/compare/v0.52.0...v0.52.1) (2026-12-13)


### Bug Fixes

* **intelligence:** tell a looping answer from a long one; keep facts without a domain ([#410](https://github.com/gordonkjlee/facthouse/issues/410)) ([29f3ba4](https://github.com/gordonkjlee/facthouse/commit/29f3ba4be374466ba169871eed0e0b8e23411197))

## [0.52.0](https://github.com/gordonkjlee/facthouse/compare/v0.51.0...v0.52.0) (2026-12-13)


### ⚠ BREAKING CHANGES

* **store:** a store opened by this version can no longer be changed by Facthouse 0.51 or older; those versions can still read it. Move every tool that uses one store, including the global facthouse command used by hooks, to the same version together. Node 22.16 or later is now required on the 22 line (was 22.5): earlier 22 releases have no full-text search in their built-in SQLite.

### Features

* **cli:** add facthouse doctor and --version ([#403](https://github.com/gordonkjlee/facthouse/issues/403)) ([b1ec96b](https://github.com/gordonkjlee/facthouse/commit/b1ec96b1338dcbb6636140c4bd35a69b271aff27))
* **init:** register the server once for all projects ([#405](https://github.com/gordonkjlee/facthouse/issues/405)) ([0890de3](https://github.com/gordonkjlee/facthouse/commit/0890de33e6b1ced3f41eb6bbd44121c1c0b476e8))
* **store:** guard who may change a store; upgrade it safely ([8b88016](https://github.com/gordonkjlee/facthouse/commit/8b880162b5e307184f0ef3998bf75fb9116114c5))


### Bug Fixes

* **intelligence:** never take a cut prompt as read on HTTP extract ([#406](https://github.com/gordonkjlee/facthouse/issues/406)) ([5c2b005](https://github.com/gordonkjlee/facthouse/commit/5c2b005ba6999229e91379ee111eedfef0c63b99))

## [0.51.0](https://github.com/gordonkjlee/facthouse/compare/v0.50.0...v0.51.0) (2026-12-11)


### Features

* **cli:** add copy directories in settings and a one-off import ([#401](https://github.com/gordonkjlee/facthouse/issues/401)) ([c882567](https://github.com/gordonkjlee/facthouse/commit/c882567008f036cb3bc704ca48dccf8784e0310f))
* **copy:** copy a whole Claude home by default; skip automated runs ([#398](https://github.com/gordonkjlee/facthouse/issues/398)) ([1770842](https://github.com/gordonkjlee/facthouse/commit/17708425bce6006c5b987bfd2efb9db37bc6af92))


### Bug Fixes

* **copy:** continue a conversation by its id, not its file path ([#399](https://github.com/gordonkjlee/facthouse/issues/399)) ([2fde84d](https://github.com/gordonkjlee/facthouse/commit/2fde84df6ae3d0667860a5190a650c5252e2ea54))

## [0.50.0](https://github.com/gordonkjlee/facthouse/compare/v0.49.2...v0.50.0) (2026-12-11)


### Features

* **cli:** import progress screen with steps, clock, time left and tips ([#393](https://github.com/gordonkjlee/facthouse/issues/393)) ([6c1dff7](https://github.com/gordonkjlee/facthouse/commit/6c1dff7c9d482ac447d9a7a4aef24c80caf8b45f))
* **init:** pick projects from the client's own logs ([#392](https://github.com/gordonkjlee/facthouse/issues/392)) ([6da8c58](https://github.com/gordonkjlee/facthouse/commit/6da8c58cee4c1270fea63ee38690afbbfa9a7ed4))
* **intelligence:** pin claude -p effort per step ([#395](https://github.com/gordonkjlee/facthouse/issues/395)) ([881651f](https://github.com/gordonkjlee/facthouse/commit/881651fe749b81ca5b62df03ccc39d6a61d7dac7))


### Bug Fixes

* **cli:** say lines, not events, and make Quick Start runnable ([#391](https://github.com/gordonkjlee/facthouse/issues/391)) ([6ec05d4](https://github.com/gordonkjlee/facthouse/commit/6ec05d4fdde1d659b617fc5254770b45750493cf))


### Performance

* **extract:** read several conversations at once on the CLI ([#394](https://github.com/gordonkjlee/facthouse/issues/394)) ([a560eb3](https://github.com/gordonkjlee/facthouse/commit/a560eb389e77e23994c164b5cd8727613a2a1db2))
* **integrate:** judge replaced facts in batches on the CLI provider ([#396](https://github.com/gordonkjlee/facthouse/issues/396)) ([65e7fe3](https://github.com/gordonkjlee/facthouse/commit/65e7fe3de9f3f304e48c9a8c767e3a317e7574ba))

## [0.49.2](https://github.com/gordonkjlee/facthouse/compare/v0.49.1...v0.49.2) (2026-12-11)


### Bug Fixes

* **cli:** printed commands name the store they act on ([#389](https://github.com/gordonkjlee/facthouse/issues/389)) ([cffc918](https://github.com/gordonkjlee/facthouse/commit/cffc9182df7bd191ad862a57f5bb6c5dff5d075c))

## [0.49.1](https://github.com/gordonkjlee/facthouse/compare/v0.49.0...v0.49.1) (2026-12-08)


### Bug Fixes

* **integrate:** a fact can replace an earlier fact of the same run ([#387](https://github.com/gordonkjlee/facthouse/issues/387)) ([791fc25](https://github.com/gordonkjlee/facthouse/commit/791fc25eaf9c4fbf4598ac653efad8f2b766c9bb))

## [0.49.0](https://github.com/gordonkjlee/facthouse/compare/v0.48.0...v0.49.0) (2026-12-07)


### Features

* **search:** a query finds a fact even when it carries a word the fact lacks ([#385](https://github.com/gordonkjlee/facthouse/issues/385)) ([e481344](https://github.com/gordonkjlee/facthouse/commit/e48134401011e1ccf8038c37e8fba5651deb5999))

## [0.48.0](https://github.com/gordonkjlee/facthouse/compare/v0.47.0...v0.48.0) (2026-12-07)


### Features

* **db:** give existing facts a said time once, where the store can tell ([#383](https://github.com/gordonkjlee/facthouse/issues/383)) ([21d6b5f](https://github.com/gordonkjlee/facthouse/commit/21d6b5fac9d83e25464b4ba57bf3d801177e834b))
* **search:** recency runs from when a fact was said, where the store knows it ([#381](https://github.com/gordonkjlee/facthouse/issues/381)) ([ab2f087](https://github.com/gordonkjlee/facthouse/commit/ab2f08717170253c8d7ec3eac8b916bc87f037e2))

## [0.47.0](https://github.com/gordonkjlee/facthouse/compare/v0.46.0...v0.47.0) (2026-12-07)


### Features

* **search:** recency runs from when a fact was last heard; a dated event is not replaced by a later one ([#380](https://github.com/gordonkjlee/facthouse/issues/380)) ([db53a33](https://github.com/gordonkjlee/facthouse/commit/db53a33f94cdfd6b0be0f90dacc1ae28392dda50))
* **tools:** a condition on a fact can be dropped (check_fact unconditional) ([#378](https://github.com/gordonkjlee/facthouse/issues/378)) ([bbb602f](https://github.com/gordonkjlee/facthouse/commit/bbb602fbaa2c03e0d1c647410f4608e69feda8ce))

## [0.46.0](https://github.com/gordonkjlee/facthouse/compare/v0.45.0...v0.46.0) (2026-12-07)


### Features

* **tools:** a fact can hold in a stated situation (check_fact conditional) ([#374](https://github.com/gordonkjlee/facthouse/issues/374)) ([3e93833](https://github.com/gordonkjlee/facthouse/commit/3e9383379efeba6f4ecfe53f16ffc84f12a13fc1))

## [0.45.0](https://github.com/gordonkjlee/facthouse/compare/v0.44.1...v0.45.0) (2026-12-07)


### Features

* **intelligence:** open conflicts are stored state, flagged on both sides ([#372](https://github.com/gordonkjlee/facthouse/issues/372)) ([e13ff96](https://github.com/gordonkjlee/facthouse/commit/e13ff9634917ba71f0e6b450738afa04851bffe1))

## [0.44.1](https://github.com/gordonkjlee/facthouse/compare/v0.44.0...v0.44.1) (2026-12-06)


### Bug Fixes

* **briefing:** conflicts from runs without a summary reach the briefing ([#370](https://github.com/gordonkjlee/facthouse/issues/370)) ([ad57ae1](https://github.com/gordonkjlee/facthouse/commit/ad57ae14cfcdf4ed2eb1f64bf0db95bfe71834a1))

## [0.44.0](https://github.com/gordonkjlee/facthouse/compare/v0.43.0...v0.44.0) (2026-12-06)


### Features

* **inspect:** show facts the user denied ([#368](https://github.com/gordonkjlee/facthouse/issues/368)) ([8ff2bc6](https://github.com/gordonkjlee/facthouse/commit/8ff2bc6c4b1b64d86a3f9b25403e23a9fbe1da7c))

## [0.43.0](https://github.com/gordonkjlee/facthouse/compare/v0.42.1...v0.43.0) (2026-12-06)


### Features

* **intelligence:** a denied statement that comes back asks before use ([#366](https://github.com/gordonkjlee/facthouse/issues/366)) ([162514a](https://github.com/gordonkjlee/facthouse/commit/162514adef77f27f83c00502ba2ec4eb5e879ea6))

## [0.42.1](https://github.com/gordonkjlee/facthouse/compare/v0.42.0...v0.42.1) (2026-12-05)


### Bug Fixes

* **mcp:** rule text defers to the server; empty-store briefing names no CLI command ([#362](https://github.com/gordonkjlee/facthouse/issues/362)) ([c162700](https://github.com/gordonkjlee/facthouse/commit/c162700cd84d817694e25134542ed3cc9f0beb3c))

## [0.42.0](https://github.com/gordonkjlee/facthouse/compare/v0.41.1...v0.42.0) (2026-11-30)


### Features

* **mcp:** keep the session-start briefing inside a token budget ([#360](https://github.com/gordonkjlee/facthouse/issues/360)) ([ee4d8ed](https://github.com/gordonkjlee/facthouse/commit/ee4d8ed616537dbb9ffc52650f8efa36bc6cc2d1))

## [0.41.1](https://github.com/gordonkjlee/facthouse/compare/v0.41.0...v0.41.1) (2026-11-30)


### Bug Fixes

* **cli:** say corrections are the provider's reading; test a dispute ending by supersession ([#358](https://github.com/gordonkjlee/facthouse/issues/358)) ([8bc788a](https://github.com/gordonkjlee/facthouse/commit/8bc788a25ef69368bfe53c889a5f1782fd786804))

## [0.41.0](https://github.com/gordonkjlee/facthouse/compare/v0.40.0...v0.41.0) (2026-11-30)


### Features

* **intelligence:** record the user's answer on checked facts and tell corrections from changes ([#356](https://github.com/gordonkjlee/facthouse/issues/356)) ([addada2](https://github.com/gordonkjlee/facthouse/commit/addada2a5a32f1b5e197a3e1ef33c294f3cbc7bf))

## [0.40.0](https://github.com/gordonkjlee/facthouse/compare/v0.39.0...v0.40.0) (2026-11-30)


### Features

* **intelligence:** derive confidence from evidence and tell clients how to use it ([#354](https://github.com/gordonkjlee/facthouse/issues/354)) ([6159b6e](https://github.com/gordonkjlee/facthouse/commit/6159b6e4ee0691e8462f6b8c630176122fde259a))

## [0.39.0](https://github.com/gordonkjlee/facthouse/compare/v0.38.0...v0.39.0) (2026-11-30)


### Features

* **intelligence:** make integrate safe to repeat ([#352](https://github.com/gordonkjlee/facthouse/issues/352)) ([9221914](https://github.com/gordonkjlee/facthouse/commit/9221914635ad89dba92e48a0979ff155eb00005b))

## [0.38.0](https://github.com/gordonkjlee/facthouse/compare/v0.37.0...v0.38.0) (2026-11-30)


### Features

* **intelligence:** quarantine an extract chunk that keeps failing ([#349](https://github.com/gordonkjlee/facthouse/issues/349)) ([8e41ff7](https://github.com/gordonkjlee/facthouse/commit/8e41ff715b890b2eea2d4575da05543e83acfaff))

## [0.37.0](https://github.com/gordonkjlee/facthouse/compare/v0.36.1...v0.37.0) (2026-11-29)


### Features

* **mcp:** record the client's project on sessions it starts ([#347](https://github.com/gordonkjlee/facthouse/issues/347)) ([a09d023](https://github.com/gordonkjlee/facthouse/commit/a09d023392e0c6557eb11a7fe48c8e80a659e802))

## [0.36.1](https://github.com/gordonkjlee/facthouse/compare/v0.36.0...v0.36.1) (2026-11-29)


### Bug Fixes

* stop inspect page overflowing on phone widths ([#342](https://github.com/gordonkjlee/facthouse/issues/342)) ([f758571](https://github.com/gordonkjlee/facthouse/commit/f7585712f33973dbd27a0dff508d995a5ad34d59))

## [0.36.0](https://github.com/gordonkjlee/facthouse/compare/v0.35.2...v0.36.0) (2026-11-19)


### Features

* Cursor and Claude Code plugin with memory skills ([#339](https://github.com/gordonkjlee/facthouse/issues/339)) ([de516d1](https://github.com/gordonkjlee/facthouse/commit/de516d11e6bd3b9e83043d59c7ee325c831eb98d))

## [0.35.2](https://github.com/gordonkjlee/facthouse/compare/v0.35.1...v0.35.2) (2026-11-19)


### Bug Fixes

* encode Grok session folders like urlencoding ([#336](https://github.com/gordonkjlee/facthouse/issues/336)) ([8d6f205](https://github.com/gordonkjlee/facthouse/commit/8d6f20578aabab24a77ac9a7685c960bdfa39f35))

## [0.35.1](https://github.com/gordonkjlee/facthouse/compare/v0.35.0...v0.35.1) (2026-11-19)


### Bug Fixes

* keep the consolidation lock alive with a heartbeat ([#334](https://github.com/gordonkjlee/facthouse/issues/334)) ([37a6161](https://github.com/gordonkjlee/facthouse/commit/37a6161925e77cd46adf252d668499af27574be1))

## [0.35.0](https://github.com/gordonkjlee/facthouse/compare/v0.34.0...v0.35.0) (2026-11-19)


### Features

* stop consolidate mid-run when the token budget is reached ([#330](https://github.com/gordonkjlee/facthouse/issues/330)) ([4bb23c4](https://github.com/gordonkjlee/facthouse/commit/4bb23c4e4dadc9e0c154b5f63462f78ce11bcc7b))

## [0.34.0](https://github.com/gordonkjlee/facthouse/compare/v0.33.0...v0.34.0) (2026-11-17)


### Features

* provenance and context-aware supersession ([#328](https://github.com/gordonkjlee/facthouse/issues/328)) ([25e22a5](https://github.com/gordonkjlee/facthouse/commit/25e22a5976ffc4010276cb26a8ab76051321aabd))

## [0.33.0](https://github.com/gordonkjlee/facthouse/compare/v0.32.0...v0.33.0) (2026-11-16)


### Features

* **init:** offer Grok Build in setup ([#325](https://github.com/gordonkjlee/facthouse/issues/325)) ([606dd96](https://github.com/gordonkjlee/facthouse/commit/606dd96ee2cb8f8ceab8aadb76f0bd075eefa9af))


### Bug Fixes

* **ci:** tarball wait reads an empty URL ([#327](https://github.com/gordonkjlee/facthouse/issues/327)) ([bf3c3a0](https://github.com/gordonkjlee/facthouse/commit/bf3c3a0b05679d8df4d162675a9989c3bdec2397))

## [0.32.0](https://github.com/gordonkjlee/facthouse/compare/v0.31.0...v0.32.0) (2026-11-16)


### Features

* **sources:** copy Grok Build sessions into the same store ([#294](https://github.com/gordonkjlee/facthouse/issues/294)) ([5a18d39](https://github.com/gordonkjlee/facthouse/commit/5a18d396e20c07d12180f6a88740d3cb784ad409))


### Bug Fixes

* **copy:** restore approved short pitch ([#319](https://github.com/gordonkjlee/facthouse/issues/319)) ([dcf5e75](https://github.com/gordonkjlee/facthouse/commit/dcf5e752452e69e31267359f20438854b578f095))

## [0.31.0](https://github.com/gordonkjlee/facthouse/compare/v0.30.0...v0.31.0) (2026-09-10)


### Features

* **cli:** print MCP snippet before extract ([#272](https://github.com/gordonkjlee/facthouse/issues/272)) ([c9d8a6f](https://github.com/gordonkjlee/facthouse/commit/c9d8a6f02a5eae4ea91361896ead4f2f7ff7a3e0))
* **cli:** walk up to a project .facthouse store ([#275](https://github.com/gordonkjlee/facthouse/issues/275)) ([8ad6438](https://github.com/gordonkjlee/facthouse/commit/8ad6438934de45bd1862e6cef5e2ff0ee12a87ef))


### Bug Fixes

* **ci:** Windows capture tests were load detectors ([#268](https://github.com/gordonkjlee/facthouse/issues/268)) ([3862f4e](https://github.com/gordonkjlee/facthouse/commit/3862f4eb86ac1b40c474ed036756379d053c9e32))
* **cli:** honest historic extract, progress, Ctrl+C ([#273](https://github.com/gordonkjlee/facthouse/issues/273)) ([845cdac](https://github.com/gordonkjlee/facthouse/commit/845cdac682c87596b35249b224ef59e4290b3601))
* **cli:** name MCP config files on the init done card ([#274](https://github.com/gordonkjlee/facthouse/issues/274)) ([f92ab8c](https://github.com/gordonkjlee/facthouse/commit/f92ab8cf8f86e33271ca89d97d7bdd90f6380c43))
* **cli:** name the config file on init status lines ([#277](https://github.com/gordonkjlee/facthouse/issues/277)) ([2e69b2a](https://github.com/gordonkjlee/facthouse/commit/2e69b2a41c0eb2050a1e8568897b64a773e3af59))
* **cli:** report embed on consolidate ([#279](https://github.com/gordonkjlee/facthouse/issues/279)) ([a0104ea](https://github.com/gordonkjlee/facthouse/commit/a0104ea6a4d8f364bd4703cd557519ae75d89239))
* **cli:** show embed queue on stats and TTY ([#280](https://github.com/gordonkjlee/facthouse/issues/280)) ([1da04f1](https://github.com/gordonkjlee/facthouse/commit/1da04f13e5e697e087509f5943672ca69bd2464f))
* **deps:** add zod as a direct dependency ([#271](https://github.com/gordonkjlee/facthouse/issues/271)) ([d243686](https://github.com/gordonkjlee/facthouse/commit/d24368607cea2ea5805f6a2ae78a20ef130b3b66))


### Performance

* **cli:** one-pass inspect Data matching ([#276](https://github.com/gordonkjlee/facthouse/issues/276)) ([2bc2e7a](https://github.com/gordonkjlee/facthouse/commit/2bc2e7a3d119ccb9e7b35ea1041779f06dfce8d8))

## [0.30.0](https://github.com/gordonkjlee/facthouse/compare/v0.29.1...v0.30.0) (2026-09-06)


### Features

* **brand:** replace mascot with constellation house ([#262](https://github.com/gordonkjlee/facthouse/issues/262)) ([e730bfe](https://github.com/gordonkjlee/facthouse/commit/e730bfeda3c15f9d6b1b4ba42bccfc238eb6d5a9))


### Bug Fixes

* **cli:** drop TTY residue on init --web and offer historic after it ([#260](https://github.com/gordonkjlee/facthouse/issues/260)) ([d923792](https://github.com/gordonkjlee/facthouse/commit/d92379217982afcd6d2310117b4d0045c38a2eab))

## [0.29.1](https://github.com/gordonkjlee/facthouse/compare/v0.29.0...v0.29.1) (2026-09-05)


### Bug Fixes

* shorten MCP Registry description to 100-char max ([#257](https://github.com/gordonkjlee/facthouse/issues/257)) ([10bcdae](https://github.com/gordonkjlee/facthouse/commit/10bcdaed757f66960e76fe267643c12d8d9b5b84))

## [0.29.0](https://github.com/gordonkjlee/facthouse/compare/v0.28.1...v0.29.0) (2026-09-05)


### Features

* **cli:** one HTML kit, two verb-honest web modes ([#256](https://github.com/gordonkjlee/facthouse/issues/256)) ([c929ce5](https://github.com/gordonkjlee/facthouse/commit/c929ce5a97bb30820859fbc30f3c39a769f76579))


### Bug Fixes

* **intelligence:** idle stream-json timeout for consolidate ([#254](https://github.com/gordonkjlee/facthouse/issues/254)) ([32556cf](https://github.com/gordonkjlee/facthouse/commit/32556cfb564ce81677da61a992512bab01767f9d))

## [0.28.1](https://github.com/gordonkjlee/facthouse/compare/v0.28.0...v0.28.1) (2026-09-04)


### Bug Fixes

* **cli:** honest init on config, warning, and copy ([#250](https://github.com/gordonkjlee/facthouse/issues/250)) ([1518e8d](https://github.com/gordonkjlee/facthouse/commit/1518e8ddd98104fc3ab8cf5ca98ce033f9bc7b66))

## [0.28.0](https://github.com/gordonkjlee/facthouse/compare/v0.27.1...v0.28.0) (2026-09-04)


### Features

* **cli:** first-run extract-all and sonnet integrate ([#248](https://github.com/gordonkjlee/facthouse/issues/248)) ([2ab81e9](https://github.com/gordonkjlee/facthouse/commit/2ab81e980d4978146c28822c398494a2b6951358))
* **cli:** make TTY init the first-run wizard ([#246](https://github.com/gordonkjlee/facthouse/issues/246)) ([cc04e10](https://github.com/gordonkjlee/facthouse/commit/cc04e1069cf9e9d32ddf2d435ff9586f1d5802fd))

## [0.27.1](https://github.com/gordonkjlee/facthouse/compare/v0.27.0...v0.27.1) (2026-09-04)


### Bug Fixes

* **intelligence:** freeze token-budget reset clock in tests ([#244](https://github.com/gordonkjlee/facthouse/issues/244)) ([91fc295](https://github.com/gordonkjlee/facthouse/commit/91fc2955af0c4afb43f93862d19f2d86a00ae10c))

## [0.27.0](https://github.com/gordonkjlee/factmem/compare/v0.26.0...v0.27.0) (2026-09-03)


### ⚠ BREAKING CHANGES

* @factmem/mcp and @openmem/mcp are not published from this cut. FACTMEM_* / OPENMEMORY_* and ~/.factmem / ~/.openmemory are ignored. Windows notify pipe is facthouse-.

### Features

* rebrand as Facthouse and drop linger ([#239](https://github.com/gordonkjlee/factmem/issues/239)) ([1aa54c1](https://github.com/gordonkjlee/factmem/commit/1aa54c16979f483f7432a1d0d06a24aee7326f96))

## [0.26.0](https://github.com/gordonkjlee/factmem/compare/v0.25.0...v0.26.0) (2026-09-02)


### ⚠ BREAKING CHANGES

* **cli:** `factmem pull`, `factmem signal`, and `factmem log-event` are removed. Use `consolidate`, `notify`, and `record`.
* `factmem pull`, `factmem signal`, and `factmem log-event` are hidden aliases; use `consolidate`, `notify`, and `record`. The PreCompact hook recipe is `factmem notify compaction`. The consolidate result key `facts_graduated` is now `facts_integrated`.

### Features

* **cli:** remove the 0.25 verbs pull, signal, and log-event ([#234](https://github.com/gordonkjlee/factmem/issues/234)) ([8c475e3](https://github.com/gordonkjlee/factmem/commit/8c475e38ebb2cba05d9ddc7765611f11382a25b9))
* one pipeline vocabulary — copy, extract, integrate, consolidate ([#233](https://github.com/gordonkjlee/factmem/issues/233)) ([1b1153f](https://github.com/gordonkjlee/factmem/commit/1b1153f8af54c92dd504747fd4673f296c901fac))


### Bug Fixes

* **cli:** clear lint errors left by onboarding merge ([#231](https://github.com/gordonkjlee/factmem/issues/231)) ([aa7127b](https://github.com/gordonkjlee/factmem/commit/aa7127b7ba68ea20aab385531ce60a50be2abf0b))

## [0.25.0](https://github.com/gordonkjlee/factmem/compare/v0.24.2...v0.25.0) (2026-09-01)


### Features

* add JSON-LD and IndexNow to factmem.dev ([f105638](https://github.com/gordonkjlee/factmem/commit/f10563887b9c7d21b9ffec809cfcf1f40999fd87))
* **cli:** add HTTP extract and factmem settings ([#223](https://github.com/gordonkjlee/factmem/issues/223)) ([f1a37f7](https://github.com/gordonkjlee/factmem/commit/f1a37f7f435cc1ea34aec4acfb3dcb8d665e8a3e))
* **cli:** ship stranger-first onboarding ([#228](https://github.com/gordonkjlee/factmem/issues/228)) ([ddf03c6](https://github.com/gordonkjlee/factmem/commit/ddf03c65d69f685747df0ab5afac12d2e979af52))


### Bug Fixes

* **cli:** drop unused onboarding lint leftovers ([#230](https://github.com/gordonkjlee/factmem/issues/230)) ([bde8053](https://github.com/gordonkjlee/factmem/commit/bde8053f35120b0914d7d9266282c69d6ba5d4f3))

## [0.24.2](https://github.com/gordonkjlee/factmem/compare/v0.24.1...v0.24.2) (2026-08-31)


### Bug Fixes

* pin leftover 0.22.0 snippets and add MCP registry metadata ([feabb9f](https://github.com/gordonkjlee/factmem/commit/feabb9f40c871763c1fa888c6fa4202532450d6d))

## [0.24.1](https://github.com/gordonkjlee/factmem/compare/v0.24.0...v0.24.1) (2026-08-31)


### Bug Fixes

* **ci:** publish linger @openmem/mcp when FactMem is already live ([#216](https://github.com/gordonkjlee/factmem/issues/216)) ([f808381](https://github.com/gordonkjlee/factmem/commit/f808381d8ccc18b6bd4102b00bda99332ab3fae8))

## [0.24.0](https://github.com/gordonkjlee/openmemory/compare/v0.23.0...v0.24.0) (2026-08-31)


### Features

* rebrand as FactMem with legacy shims ([#214](https://github.com/gordonkjlee/openmemory/issues/214)) ([d65d11c](https://github.com/gordonkjlee/openmemory/commit/d65d11cd55d01898e19fe3a58c2a24db939939a4))
* rebuild factmem.dev from README via GitHub Pages ([#212](https://github.com/gordonkjlee/openmemory/issues/212)) ([b02b8f3](https://github.com/gordonkjlee/openmemory/commit/b02b8f38f7d60948e7e43dcd46b16c922ed29079))

## [0.23.0](https://github.com/gordonkjlee/openmemory/compare/v0.22.0...v0.23.0) (2026-08-31)


### Features

* cap billed extract with a token budget ([#206](https://github.com/gordonkjlee/openmemory/issues/206)) ([a8fc493](https://github.com/gordonkjlee/openmemory/commit/a8fc4933233f507b2f5ac047ac07c8889114c3a3))
* **cli:** add intelligence spend meter to inspect ([#203](https://github.com/gordonkjlee/openmemory/issues/203)) ([7826db9](https://github.com/gordonkjlee/openmemory/commit/7826db9dc93aec2b91e2948fce28712d416a4a31))
* **cli:** add openmemory inspect ([#201](https://github.com/gordonkjlee/openmemory/issues/201)) ([2975dc1](https://github.com/gordonkjlee/openmemory/commit/2975dc1d11546abf0ac5ae4357d7bf42a20e565c))
* **cli:** apply Ledger mascot and colours to inspect and README ([#204](https://github.com/gordonkjlee/openmemory/issues/204)) ([18d1606](https://github.com/gordonkjlee/openmemory/commit/18d16066d4925542ff2e275208f5753a27ad8263))
* **cli:** restyle inspect chrome and clarify the README ([#207](https://github.com/gordonkjlee/openmemory/issues/207)) ([9647cfe](https://github.com/gordonkjlee/openmemory/commit/9647cfe469d4b97446d76cdcbd8d6d7c412c6adf))
* **db:** keep extract progress per conversation ([#199](https://github.com/gordonkjlee/openmemory/issues/199)) ([88857c3](https://github.com/gordonkjlee/openmemory/commit/88857c3be64435c8756441ae8fc36cb6885bc972))
* **graph:** reuse unambiguous type-split entities ([#202](https://github.com/gordonkjlee/openmemory/issues/202)) ([11a47c2](https://github.com/gordonkjlee/openmemory/commit/11a47c242f9fcf12164ddec03913b9c26a1849bb))
* **graph:** union type-split entities on named lookup ([#200](https://github.com/gordonkjlee/openmemory/issues/200)) ([8ddf0e1](https://github.com/gordonkjlee/openmemory/commit/8ddf0e18ef507a413878fddcecf60766a5806b19))
* **graph:** walk confirmed same-as entity links ([#205](https://github.com/gordonkjlee/openmemory/issues/205)) ([6683161](https://github.com/gordonkjlee/openmemory/commit/6683161aee32ef2ffda168f214c6e96bb9f4adc7))


### Bug Fixes

* **cli:** show pending on search and simplify first-run ([#211](https://github.com/gordonkjlee/openmemory/issues/211)) ([1fc71d3](https://github.com/gordonkjlee/openmemory/commit/1fc71d39ccde3fcb19ed9c106e254ceab1aa6de2))
* **cli:** show used, remaining, and when the cap refills ([#208](https://github.com/gordonkjlee/openmemory/issues/208)) ([1f55d82](https://github.com/gordonkjlee/openmemory/commit/1f55d82c9371e3d52476a1dfcd1031be780ba66a))
* **extract:** reuse store vocabulary and stop provenance spray ([#197](https://github.com/gordonkjlee/openmemory/issues/197)) ([f8e8fc8](https://github.com/gordonkjlee/openmemory/commit/f8e8fc821d4ccaf68307171afe3c5c2bf476975f))

## [0.22.0](https://github.com/gordonkjlee/openmemory/compare/v0.21.0...v0.22.0) (2026-08-28)


### Features

* **db:** attribute owner speech and record backing ([#195](https://github.com/gordonkjlee/openmemory/issues/195)) ([cd3b8f5](https://github.com/gordonkjlee/openmemory/commit/cd3b8f5ea8548557c6f9cf47b3050f9fcd4a6ea7))
* **db:** cap store size and report reclaimable D ([#196](https://github.com/gordonkjlee/openmemory/issues/196)) ([7f5db7f](https://github.com/gordonkjlee/openmemory/commit/7f5db7f104e07187b9df6f8fc9f98f30e4b7e38a))
* **db:** connect Postgres when asked, fail closed ([#190](https://github.com/gordonkjlee/openmemory/issues/190)) ([f520bec](https://github.com/gordonkjlee/openmemory/commit/f520bec5e6d6329ab54d3f43d0bec2fc4c92e8b2))
* **search:** HNSW on Postgres when meaning-vectors are large ([#192](https://github.com/gordonkjlee/openmemory/issues/192)) ([9d3010c](https://github.com/gordonkjlee/openmemory/commit/9d3010c965463a926d3d64df5287a25f5bfde940))
* **search:** HNSW on SQLite for large stores ([#194](https://github.com/gordonkjlee/openmemory/issues/194)) ([8df3fe0](https://github.com/gordonkjlee/openmemory/commit/8df3fe06a45f099a95eddd4330eb3e59c395fa2b))

## [0.21.0](https://github.com/gordonkjlee/openmemory/compare/v0.20.0...v0.21.0) (2026-08-27)


### Features

* **cli:** interactive init on a TTY ([#187](https://github.com/gordonkjlee/openmemory/issues/187)) ([44898fe](https://github.com/gordonkjlee/openmemory/commit/44898fe4066e3d7678170e6178860085fecc24af))

## [0.20.0](https://github.com/gordonkjlee/openmemory/compare/v0.19.0...v0.20.0) (2026-08-27)


### Features

* **cli:** derive MCP names from the data directory ([#182](https://github.com/gordonkjlee/openmemory/issues/182)) ([f53e4c8](https://github.com/gordonkjlee/openmemory/commit/f53e4c832647e3e5920d952b5d459495d844eb88))


### Bug Fixes

* **cli:** always log stage failures and retry extract once ([#183](https://github.com/gordonkjlee/openmemory/issues/183)) ([fb9a348](https://github.com/gordonkjlee/openmemory/commit/fb9a3481cda45a3e9a93a69e74c2e83b3c31028d))
* **extract:** bound prompts, honour batch size, keep an honest prefix ([#185](https://github.com/gordonkjlee/openmemory/issues/185)) ([156a086](https://github.com/gordonkjlee/openmemory/commit/156a0860903bec0421de6a6e70ffc78e434adf39))

## [0.19.0](https://github.com/gordonkjlee/openmemory/compare/v0.18.0...v0.19.0) (2026-08-26)


### Features

* **cli:** add Cursor JSONL pull adapter ([#173](https://github.com/gordonkjlee/openmemory/issues/173)) ([0255303](https://github.com/gordonkjlee/openmemory/commit/0255303506a4839e1c464ae5c389a281ee699c41))
* **cli:** treat two data dirs as two brains ([#167](https://github.com/gordonkjlee/openmemory/issues/167)) ([08fd73e](https://github.com/gordonkjlee/openmemory/commit/08fd73e018ea31b667d8fe06f549b844f19b9737))
* **config:** refuse unshipped storage engines ([#179](https://github.com/gordonkjlee/openmemory/issues/179)) ([a15e90f](https://github.com/gordonkjlee/openmemory/commit/a15e90f19fb748c06c45fdb10711f6e6748f64d1))
* **db:** add named speaker beside role ([#178](https://github.com/gordonkjlee/openmemory/issues/178)) ([979279a](https://github.com/gordonkjlee/openmemory/commit/979279aa8b2824a3c3fa527f376ea4b05ae20cde))
* **db:** add Postgres dialect against PGlite ([#181](https://github.com/gordonkjlee/openmemory/issues/181)) ([629bf87](https://github.com/gordonkjlee/openmemory/commit/629bf87ffc32571b402c320bc3886417d0c8c88f))
* **db:** make the database handle async ([#180](https://github.com/gordonkjlee/openmemory/issues/180)) ([3aff6ed](https://github.com/gordonkjlee/openmemory/commit/3aff6ed6635193e9f73af7f2f8390be33f4ce18b))
* **db:** stamp speaker role on extracted facts ([#177](https://github.com/gordonkjlee/openmemory/issues/177)) ([c2a3150](https://github.com/gordonkjlee/openmemory/commit/c2a31507d694b6f91141c468635af1ebb49b33a6))
* **intelligence:** bind extract dates to said_at ([#171](https://github.com/gordonkjlee/openmemory/issues/171)) ([14c0369](https://github.com/gordonkjlee/openmemory/commit/14c0369e7729773d4f1de9718a7c0296cd357446))
* **intelligence:** unify durable-fact instruction ([#175](https://github.com/gordonkjlee/openmemory/issues/175)) ([422120e](https://github.com/gordonkjlee/openmemory/commit/422120ecba691ef53ba5a14a59d3a84d68f2f883))
* **search:** add as-of system-time recall ([#168](https://github.com/gordonkjlee/openmemory/issues/168)) ([2b2e686](https://github.com/gordonkjlee/openmemory/commit/2b2e686e79f5bbbe27c1c9262054a1425041c470))
* **sources:** store JSONL time on pulled events ([#169](https://github.com/gordonkjlee/openmemory/issues/169)) ([371f100](https://github.com/gordonkjlee/openmemory/commit/371f100a169c4985092a282dc42ee50d9d64cce9))
* **tools:** add gated inference capture ([#174](https://github.com/gordonkjlee/openmemory/issues/174)) ([a5a98b7](https://github.com/gordonkjlee/openmemory/commit/a5a98b75e0ca5ec32f935647d68c0c434e62db0c))
* **tools:** get_entity falls back to mention search ([#172](https://github.com/gordonkjlee/openmemory/issues/172)) ([c5d2e23](https://github.com/gordonkjlee/openmemory/commit/c5d2e23ea12d4c82691e31f2e3968a2eed95e0de))


### Bug Fixes

* **cli:** stamp hook time as occurred_at ([#170](https://github.com/gordonkjlee/openmemory/issues/170)) ([3bb2582](https://github.com/gordonkjlee/openmemory/commit/3bb2582338d28ba22ce74e9ef28e77244f4d28b9))
* **db:** record project provenance on sessions ([#164](https://github.com/gordonkjlee/openmemory/issues/164)) ([462c2fd](https://github.com/gordonkjlee/openmemory/commit/462c2fd90db4e2adad0b2dfbb8c4eaa979f88079)), closes [#161](https://github.com/gordonkjlee/openmemory/issues/161)
* **sources:** record project on a no-op pull ([#166](https://github.com/gordonkjlee/openmemory/issues/166)) ([4aa5856](https://github.com/gordonkjlee/openmemory/commit/4aa5856ffd2f30a9a544e86dbe1f4c29bfd05229))

## [0.18.0](https://github.com/gordonkjlee/openmemory/compare/v0.17.0...v0.18.0) (2026-08-25)


### Features

* **intelligence:** split extract and graduate ([#158](https://github.com/gordonkjlee/openmemory/issues/158)) ([185f72d](https://github.com/gordonkjlee/openmemory/commit/185f72d0a98c391ecf421fd36a2b5d012a2ed379))


### Bug Fixes

* **intelligence:** pass CLI prompt via stdin ([#163](https://github.com/gordonkjlee/openmemory/issues/163)) ([62bd061](https://github.com/gordonkjlee/openmemory/commit/62bd06116011e827943f5c50d94ca30dd5b3b963)), closes [#160](https://github.com/gordonkjlee/openmemory/issues/160)

## [0.17.0](https://github.com/gordonkjlee/openmemory/compare/v0.16.0...v0.17.0) (2026-08-25)


### Features

* **intelligence:** pass related K into extract, not all facts ([#156](https://github.com/gordonkjlee/openmemory/issues/156)) ([7bf9851](https://github.com/gordonkjlee/openmemory/commit/7bf98511e39b4d9108242f5a776a1838673b8cb7))
* **search:** return episode slices when knowledge is thin ([#153](https://github.com/gordonkjlee/openmemory/issues/153)) ([7029c57](https://github.com/gordonkjlee/openmemory/commit/7029c57bae32e315dfca7b47d82793f46cdb06d1))
* **tools:** bootstrap tools-only clients via session context ([#155](https://github.com/gordonkjlee/openmemory/issues/155)) ([25cac5d](https://github.com/gordonkjlee/openmemory/commit/25cac5dcb98b1082eb68f4b4bf36e1eff62a82da))

## [0.16.0](https://github.com/gordonkjlee/openmemory/compare/v0.15.0...v0.16.0) (2026-08-25)


### Features

* **intelligence:** extract with now and referents ([#150](https://github.com/gordonkjlee/openmemory/issues/150)) ([bc238e3](https://github.com/gordonkjlee/openmemory/commit/bc238e35815cb035c7a8e0da5ed7b003e6678ac8))
* **tools:** match capture_fact to store mode ([#151](https://github.com/gordonkjlee/openmemory/issues/151)) ([f41e645](https://github.com/gordonkjlee/openmemory/commit/f41e64581a73f3b6fd04106bb51eaa705da332d1))


### Bug Fixes

* **cli:** tell testers how to turn pull on without hanging hooks ([#147](https://github.com/gordonkjlee/openmemory/issues/147)) ([53e320f](https://github.com/gordonkjlee/openmemory/commit/53e320f4c4a285ed4c6f799b6ce96b04f830e7a1))
* **intelligence:** extract each conversation on its own ([#149](https://github.com/gordonkjlee/openmemory/issues/149)) ([e6effcf](https://github.com/gordonkjlee/openmemory/commit/e6effcf736e5285effced12fc8aa2c73b2a7a5f9))

## [0.15.0](https://github.com/gordonkjlee/openmemory/compare/v0.14.1...v0.15.0) (2026-08-23)


### Features

* client-agnostic capture — Claude Code pull into session_events ([#144](https://github.com/gordonkjlee/openmemory/issues/144)) ([2a4346b](https://github.com/gordonkjlee/openmemory/commit/2a4346bb7660644bdbcccb397535a613fdb1e4b8))

## [0.14.1](https://github.com/gordonkjlee/openmemory/compare/v0.14.0...v0.14.1) (2026-08-10)


### Bug Fixes

* **docs:** correct an overstated figure about where facts come from ([#139](https://github.com/gordonkjlee/openmemory/issues/139)) ([4602c4c](https://github.com/gordonkjlee/openmemory/commit/4602c4c9750de6f5349426ffd40c60e654cc250c))

## [0.14.0](https://github.com/gordonkjlee/openmemory/compare/v0.13.1...v0.14.0) (2026-08-10)

**Five settings that did nothing now work.** If you had set any of them, they
were silently ignored — so your store's behaviour may change on upgrade to
whatever you asked for. Check `config.json` if you have edited it.

**`intelligence.fallback` is removed.** It was written into every generated
config as `"heuristic"` and read by nothing, so removing it changes no behaviour.
An unknown key in your existing config is ignored; you can delete the line.

**The three extraction filters are now real**, and they are the only lever over
what the extractor reads:

```jsonc
"extraction": {
  "event_types": ["message"],   // stop feeding tool output to the LLM
  "roles": ["user"],            // only what you said, not what the assistant did
  "min_content_length": 10      // skip trivial events
}
```

Measure before you narrow these. In one store wired into an agentic client, the
extracted facts originated about evenly between conversation and tool output —
**10 and 8** respectively — so excluding tool results would have cost roughly
half the knowledge, despite their being 99% of the bytes. Volume and value are
not the same axis.

> **Correction.** This entry first said tool results were the source of "267 of
> 293" facts. That counted provenance *links*, not facts, and was inflated by the
> over-linking bug fixed in 0.13.1 — a handful of facts whose text recurred in
> hundreds of tool results dominated the total. The per-fact figure is the one
> above. The advice is unchanged; the evidence for it was overstated.

### Features

* **config:** make the shipped config actually do what it says ([#137](https://github.com/gordonkjlee/openmemory/issues/137)) ([9e8f7e2](https://github.com/gordonkjlee/openmemory/commit/9e8f7e296fddb1c500a45a97006d7aaa04d50f60))

  Six fields in the default config were read by no code. A setting a user can
  change with no effect is worse than a missing setting: it reads as a working
  control and stops anyone looking further. Three instances of this shape were
  found by accident this week; a new guard now checks for it deliberately —
  every value the schema permits must be written somewhere, and every field the
  shipped config declares must be read somewhere, with exemptions requiring a
  stated reason.

  `capture.default_confidence` and `consolidation.auto_link_events` reach their
  readers for the first time; the hardcoded defaults had always won.

## [0.13.1](https://github.com/gordonkjlee/openmemory/compare/v0.13.0...v0.13.1) (2026-08-10)

**Nothing you can see changes.** Same facts, same search results, same events
linked as provenance — only the label on those links is now accurate. Worth
reading if you ever inspect why a fact is believed.

### Bug Fixes

* **intelligence:** name one origin for a fact, not every repeat of it ([#135](https://github.com/gordonkjlee/openmemory/issues/135)) ([7616267](https://github.com/gordonkjlee/openmemory/commit/7616267a310b736f41791ff81805ae1c7e083311))

  A fact's provenance marked *every* event containing its text as `primary` —
  "the event that stated this". In an agentic store the same tool output recurs
  constantly, so one fact in a measured database claimed 145 separate events as
  its origin, another 129, another 97. A question with 145 answers has none.

  The earliest occurrence is now `primary` and later ones `corroborating` — a
  value the schema and types have defined from the start and no code had ever
  written. A single occurrence is still `primary`.

## [0.13.0](https://github.com/gordonkjlee/openmemory/compare/v0.12.0...v0.13.0) (2026-08-10)

**Nothing is deleted unless you ask.** This adds a command, changes no existing
behaviour, and prunes nothing on its own.

**Worth running `openmemory stats` after upgrading.** It now reports the raw event
layer beneath your facts, which nothing previously showed. If OpenMemory is wired
into an agentic client, expect that number to dwarf everything else — logged tool
output is not knowledge, but it is stored like it. A store measured in daily use
held 47,000 events and 493 MB against 21 graduated facts, all of it healthy and
none of it visible.

**`retention.session_facts_days` is gone.** It was read by no code, so removing it
changes nothing that was happening; if you set it, it never did anything. It is
replaced by `retention.prune_keep_per_session`, which defaults to null and defers
to `extraction.working_memory_size`.

### Features

* **cli:** reclaim raw events that nothing can reach ([#133](https://github.com/gordonkjlee/openmemory/issues/133)) ([9dbcd82](https://github.com/gordonkjlee/openmemory/commit/9dbcd826037b79660dd69d3ceb71c2289f7a22c5))

  ```bash
  openmemory prune                    # report only
  openmemory prune --apply --vacuum   # delete, then rebuild the file
  ```

  An event is removed only once extraction has read it, no fact's provenance cites
  it, and it has fallen outside its own session's working-memory window — which
  consolidation re-reads for pronoun resolution. Reachability rather than age: an
  event's value has nothing to do with how old it is, and a store left quiet for a
  month must not lose events it has not extracted yet.

  No fact, entity, embedding or search result is affected. On the measured store
  the rule cleared 84.7% of event content and spared everything still in use.

* **stats:** `get_stats` and `openmemory stats` report the raw event layer.

## [0.12.0](https://github.com/gordonkjlee/openmemory/compare/v0.11.0...v0.12.0) (2026-08-10)

**Only affects stores using Voyage embeddings.** If semantic search is off (the
default) or running on Ollama, nothing changes.

**If you are on Voyage, unrelated queries will now return nothing instead of your
nearest few facts.** That is the intended behaviour and it is new: Voyage shipped
in 0.11.0 without a noise floor, so `search "quantum physics"` against a store that
knows nothing about it returned whatever scored highest anyway. If you had set
`embedding.min_similarity` yourself to work around that, your value still wins —
this only supplies a default where there was none.

### Features

* **embedding:** give Voyage its own measured noise floor
  ([#131](https://github.com/gordonkjlee/openmemory/issues/131))
  ([ae31d95](https://github.com/gordonkjlee/openmemory/commit/ae31d952bf0f8064a33e549de80d4bb51810d91d))

  Cosine similarity has no natural zero, so a query your store cannot answer still
  scores every fact in it. Measured against a synthetic store, Voyage put queries
  with a real answer at 0.401–0.622 and queries about nothing at 0.124–0.252; the
  default sits at 0.30, between the two and biased towards keeping results.

  The number lives on the provider rather than in a shared constant because the
  providers genuinely differ — Voyage's noise ceiling is 0.252 against
  `nomic-embed-text`'s 0.480. It applies to the `voyage-4` family it was measured
  on; older generations get no floor rather than a number measured elsewhere.

### Documentation

* Voyage rate-limits to **3 requests per minute** until a payment method is added to
  the account. The 200M free tokens still apply once one is, so this is a signup
  step rather than a cost — but without it, embedding a large existing store
  advances a batch at a time across several consolidation runs, with nothing to
  explain the delay.

## [0.11.0](https://github.com/gordonkjlee/openmemory/compare/v0.10.0...v0.11.0) (2026-08-10)

**Upgrading changes nothing until you opt in.** Semantic search ships disabled, so
this release behaves exactly like 0.10.0 on an existing store. That is deliberate:
enabling it means choosing an embedding model, and a model is an opinion about what
"similar" means — not a choice the engine should make on your behalf.

**To turn it on**, set `embedding.provider` in `config.json` to `"ollama"` (local,
no API key) or `"voyage"` (hosted), then run `openmemory consolidate`. Facts are
embedded when they are consolidated, so an existing store fills in on its next run
rather than needing a rebuild — and `openmemory stats` now reports how far that has
got, per model.

**Pending facts stay keyword-only.** A fact is embedded at consolidation, not at
capture, so something captured minutes ago is findable by its own words but not yet
by a paraphrase of them. `search_knowledge` returns those separately and its
description says so.

### Features

* **search:** semantic search over stored embeddings, off by default
  ([#128](https://github.com/gordonkjlee/openmemory/issues/128))
  ([56f3d9d](https://github.com/gordonkjlee/openmemory/commit/56f3d9d80bbb489a02f85287dacde85cfbd2c5b2))

  `search "shellfish"` found the allergy fact and `search "food"` did not. With a
  provider configured, both do. Semantic similarity joins keyword, structured and
  entity-graph results as a fourth list in the same rank fusion — it ranks rather
  than gates, so a fact with no embedding is still found by its words.

  Vectors are stored as BLOBs and scanned exactly, with no vector extension and no
  index: the extension is a per-platform native binary, and this project has no
  native dependencies. `embedding.dimensions` is what keeps that viable as a store
  grows, since the cost of a query is bytes read rather than arithmetic.

  Every vector records the model and dimension that produced it, and every read
  filters on both — vectors from different models are not comparable, and comparing
  them would return a confident number that means nothing.

* **stats:** `get_stats` and `openmemory stats` report semantic coverage per model,
  against the current fact count. Partial coverage is otherwise silent: search keeps
  working, so a store where embedding failed halfway looks healthy while finding less
  by meaning than you would expect.

## [0.10.0](https://github.com/gordonkjlee/openmemory/compare/v0.9.0...v0.10.0) (2026-08-10)

Two of these fixes change what your existing store contains, and neither corrects
itself — facts are immutable, so nothing already stored is rewritten.

**Facts captured before this release are under-classified.** `capture_fact` was
routing everything to the default domain and extracting no entities, so anything
captured through it — the path most assistants use — has no domain and no place in
the entity graph. New captures get both. Old ones stay as they are; there is no
reprocessing pass yet.

**Conversation events skipped by a failed extraction are still in the database, but
will not be picked up automatically.** A transient model failure used to advance the
consolidation watermark past events it never read. That no longer happens, but any
events already passed over remain unread, because the watermark has moved on.

### Features

* **graph:** designate the user, and record what a fact is about ([#122](https://github.com/gordonkjlee/openmemory/issues/122)) ([910d006](https://github.com/gordonkjlee/openmemory/commit/910d0061bb4e33361cfd3740ed8374639d1865c0))
* **graph:** rank facts about a thing above facts that merely name it ([#123](https://github.com/gordonkjlee/openmemory/issues/123)) ([de4c258](https://github.com/gordonkjlee/openmemory/commit/de4c2580f73603fb38d98065dd87c1628a0e1812))
* **intelligence:** teach extraction which thing a fact is about ([#124](https://github.com/gordonkjlee/openmemory/issues/124)) ([b093a8b](https://github.com/gordonkjlee/openmemory/commit/b093a8b33924c7d2b48628f8230731e81a7e3299))


### Bug Fixes

* **deps:** clear the three open security advisories ([#119](https://github.com/gordonkjlee/openmemory/issues/119)) ([adc929d](https://github.com/gordonkjlee/openmemory/commit/adc929d467835ad6b12434ffd536655477b919d4))
* **intelligence:** give the primary capture path real intelligence ([#126](https://github.com/gordonkjlee/openmemory/issues/126)) ([44a2e8b](https://github.com/gordonkjlee/openmemory/commit/44a2e8b0dda7748e32f5012c6833751cb7484853))
* **intelligence:** stop a failed extraction discarding events for good ([#125](https://github.com/gordonkjlee/openmemory/issues/125)) ([934ea23](https://github.com/gordonkjlee/openmemory/commit/934ea2327e02f1b4e2df3e5b8a2d609e405729ac))

## [0.9.0](https://github.com/gordonkjlee/openmemory/compare/v0.8.0...v0.9.0) (2026-08-09)

Fixes three ways the documented path silently did not work. If you captured events
through the CLI or hooks, or relied on entity links in search results, this release
changes what you get.

### Features

* **cli:** `init` now reports which consolidation intelligence the store will
  actually get, instead of leaving you to discover it. The default provider shells
  out to a CLI; when that is unavailable every stage falls back to a heuristic that
  extracts no entities and does no domain routing, and nothing said so
  ([#116](https://github.com/gordonkjlee/openmemory/issues/116))

### Bug Fixes

* **cli:** events logged without a session id were never consolidated. Both session
  columns were stored null, and consolidation returns early when it cannot resolve a
  session from a batch — so those events were not merely unattributed, they were
  never read. This affected the documented manual form of `log-event`, which
  reported success while writing rows that were skipped for ever. **If you have been
  capturing via hooks or the CLI, run `openmemory consolidate` after upgrading: the
  events are still in the database and will now be processed**
  ([#116](https://github.com/gordonkjlee/openmemory/issues/116))
* **search:** search results now include the entities each fact is linked to. The
  field was always returned empty, so the entity graph was invisible to
  `search_knowledge`, to the briefing resource, and to the CLI
  ([#116](https://github.com/gordonkjlee/openmemory/issues/116))
* **tools:** `get_stats` no longer directs assistants to a read tool that was removed
  in 0.8.0, and the README no longer tells you to configure client rules that call it
  ([#116](https://github.com/gordonkjlee/openmemory/issues/116))

### Documentation

* **readme:** adds a CLI-only walkthrough that needs no MCP client, and states plainly
  what the language model the intelligence depends on is, and what you lose without it
  ([#116](https://github.com/gordonkjlee/openmemory/issues/116))

## [0.8.0](https://github.com/gordonkjlee/openmemory/compare/v0.7.0...v0.8.0) (2026-07-17)


### Features

* importance-driven retrieval; remove the domain-named read tools ([#99](https://github.com/gordonkjlee/openmemory/issues/99)) ([3eb1086](https://github.com/gordonkjlee/openmemory/commit/3eb1086d1150ef82e5bd5a8a4dc9f6f9393bda69))
* no hardcoded categories, no hardcoded rules ([#97](https://github.com/gordonkjlee/openmemory/issues/97)) ([f6aa656](https://github.com/gordonkjlee/openmemory/commit/f6aa6568b1d0f5c8e27cd61076e9c11e27446e74))
* the engine ships no vocabulary ([#96](https://github.com/gordonkjlee/openmemory/issues/96)) ([962ea84](https://github.com/gordonkjlee/openmemory/commit/962ea8448dd7f488a61c56e93e51addb75d70b97))
* **tools:** get_people becomes get_entity — retrieve any subject, not just people ([#98](https://github.com/gordonkjlee/openmemory/issues/98)) ([1cbfba0](https://github.com/gordonkjlee/openmemory/commit/1cbfba036507214de0a94ee7017e69496c2f912e))


### Bug Fixes

* **intelligence:** make importance mean something ([#95](https://github.com/gordonkjlee/openmemory/issues/95)) ([0d1ab2f](https://github.com/gordonkjlee/openmemory/commit/0d1ab2fd9faad02f8ac368ec42751dfbb88b07b6))
* **tools:** stop get_profile dropping the user's name ([#93](https://github.com/gordonkjlee/openmemory/issues/93)) ([bba394a](https://github.com/gordonkjlee/openmemory/commit/bba394a3f5d76b0744801f6b6d9462f7e5ea65d1))

## [0.7.0](https://github.com/gordonkjlee/openmemory/compare/v0.6.0...v0.7.0) (2026-07-17)


### Features

* **search:** find facts that have been captured but not yet consolidated ([#90](https://github.com/gordonkjlee/openmemory/issues/90)) ([603eadc](https://github.com/gordonkjlee/openmemory/commit/603eadc080f3fa9c308a3413ce2752bd7266d67b))

## [0.6.0](https://github.com/gordonkjlee/openmemory/compare/v0.5.0...v0.6.0) (2026-07-17)


### Features

* **cli:** add search and stats commands ([#81](https://github.com/gordonkjlee/openmemory/issues/81)) ([9196e69](https://github.com/gordonkjlee/openmemory/commit/9196e69f9fb80abbebc8115e71ff91c38a06098a))
* **intelligence:** core domain taxonomy with an open periphery ([#85](https://github.com/gordonkjlee/openmemory/issues/85)) ([692acd8](https://github.com/gordonkjlee/openmemory/commit/692acd8c699af656682d0977bec344ddb7bbd50e))
* **server:** add memory://briefing and memory://profile resources ([#79](https://github.com/gordonkjlee/openmemory/issues/79)) ([0147f29](https://github.com/gordonkjlee/openmemory/commit/0147f290efa768590f553e832eec97c19c4c13e0))
* **tools:** make every tool description say when to call it ([#88](https://github.com/gordonkjlee/openmemory/issues/88)) ([2ec0074](https://github.com/gordonkjlee/openmemory/commit/2ec0074ff8e9b2e5aca529babe55c518be6a1329))


### Bug Fixes

* **intelligence:** route the third-person facts an AI actually captures ([#84](https://github.com/gordonkjlee/openmemory/issues/84)) ([6e3b322](https://github.com/gordonkjlee/openmemory/commit/6e3b322080741e95cac1a88dcb5f6416913ba8a1))
* **search:** rank by domain instead of gating on it ([#89](https://github.com/gordonkjlee/openmemory/issues/89)) ([5b869c8](https://github.com/gordonkjlee/openmemory/commit/5b869c843e2811ed9896dfaca7204164febf290a))

## [0.5.0](https://github.com/gordonkjlee/openmemory/compare/v0.4.0...v0.5.0) (2026-07-16)


### ⚠ BREAKING CHANGES

* **db:** requires Node >= 22.5 (node:sqlite). Node 20 reached end-of-life on 2026-04-30 and is dropped from engines and CI.

### Features

* **db:** replace better-sqlite3 with Node's built-in node:sqlite ([#78](https://github.com/gordonkjlee/openmemory/issues/78)) ([f557de6](https://github.com/gordonkjlee/openmemory/commit/f557de6a7c5663635545d8712d26e5d12ef37a29))


### Bug Fixes

* **ci:** pin npm to 11.x for publishing and guard CLI tests on sqlite ([#76](https://github.com/gordonkjlee/openmemory/issues/76)) ([a280428](https://github.com/gordonkjlee/openmemory/commit/a280428d3a9204d5aeaf2cfb7e8e80d28cdc5db2))

## [0.4.0](https://github.com/gordonkjlee/openmemory/compare/v0.3.0...v0.4.0) (2026-07-16)


### Features

* **cli:** add init command to create data dir, database, and config ([#71](https://github.com/gordonkjlee/openmemory/issues/71)) ([076292c](https://github.com/gordonkjlee/openmemory/commit/076292cf4f80005400df29d7f3532eb3fd4f8965))


### Bug Fixes

* **cli:** create the data directory when logging an event ([#74](https://github.com/gordonkjlee/openmemory/issues/74)) ([142788b](https://github.com/gordonkjlee/openmemory/commit/142788be1d27cae9817139339624d406e41edd71))

## [0.3.0](https://github.com/gordonkjlee/openmemory/compare/v0.2.0...v0.3.0) (2026-07-16)


### Features

* add session event logging with SQLite storage and CLI ([#3](https://github.com/gordonkjlee/openmemory/issues/3)) ([5bb8871](https://github.com/gordonkjlee/openmemory/commit/5bb887136e5964dc5f88b9ccfedda7a5b4924537))
* **db:** schema v3-v4 and data access layer for knowledge pipeline ([03a083f](https://github.com/gordonkjlee/openmemory/commit/03a083f4c4c8c5b7b54414b1d87da5a31e2e7da4))
* **intelligence:** add consolidation pipeline, hybrid search, and MCP tools ([#38](https://github.com/gordonkjlee/openmemory/issues/38)) ([cf8eb39](https://github.com/gordonkjlee/openmemory/commit/cf8eb395d01424cf0c033d98b90bd1821c27385f))
* **intelligence:** auto-consolidation pipeline with configurable triggers ([#44](https://github.com/gordonkjlee/openmemory/issues/44)) ([494c3f7](https://github.com/gordonkjlee/openmemory/commit/494c3f78bb1183cff353831a5a93410873452356))
* **intelligence:** default to CLI subprocess provider with kill-switch ([#66](https://github.com/gordonkjlee/openmemory/issues/66)) ([72a65ea](https://github.com/gordonkjlee/openmemory/commit/72a65ead59d7054e70d66cf6940a7a4b07e22731))
* pin version in Quick Start and auto-update via release-please ([#21](https://github.com/gordonkjlee/openmemory/issues/21)) ([9ea2c04](https://github.com/gordonkjlee/openmemory/commit/9ea2c04284c79d55a57a93363387c45cdc9a92e5))
* **types:** extend data model and config for DIKW knowledge pipeline ([#30](https://github.com/gordonkjlee/openmemory/issues/30)) ([5bb0eff](https://github.com/gordonkjlee/openmemory/commit/5bb0eff54480fdb453dcdba63d2d202aa0be1d43))
* upgrade better-sqlite3 to v12 with postinstall check ([#14](https://github.com/gordonkjlee/openmemory/issues/14)) ([4979e57](https://github.com/gordonkjlee/openmemory/commit/4979e5798a2fa51591683c4d67e4c3177aed9d83))


### Bug Fixes

* add deterministic tiebreaker to getLatestSession query ([#7](https://github.com/gordonkjlee/openmemory/issues/7)) ([4367d7a](https://github.com/gordonkjlee/openmemory/commit/4367d7a903b62092e3d76c45e919e29ce5b0a86d))
* **cli:** handle string chunks in stdin reader ([#22](https://github.com/gordonkjlee/openmemory/issues/22)) ([0a50c3d](https://github.com/gordonkjlee/openmemory/commit/0a50c3dffe6c7a9005f30678867268f323d9ccf8))
* **db:** drop FK on session_events, add dual session columns ([#28](https://github.com/gordonkjlee/openmemory/issues/28)) ([a3665e3](https://github.com/gordonkjlee/openmemory/commit/a3665e3326ed3ea61519159f93609d1a09196b68))
* make getLatestSession test deterministic with real delays ([#9](https://github.com/gordonkjlee/openmemory/issues/9)) ([22b200a](https://github.com/gordonkjlee/openmemory/commit/22b200a18745c0f830508ec2940ba691be07a3eb))
* use block annotation for release-please version in README ([#27](https://github.com/gordonkjlee/openmemory/issues/27)) ([b395b99](https://github.com/gordonkjlee/openmemory/commit/b395b99472bd646e0483e3a5eebfe4d7537b7645))

## [0.2.0](https://github.com/gordonkjlee/openmemory/compare/v0.1.0...v0.2.0) (2026-04-25)


### Features

* **intelligence:** auto-consolidation pipeline with configurable triggers ([#44](https://github.com/gordonkjlee/openmemory/issues/44)) ([a6c368a](https://github.com/gordonkjlee/openmemory/commit/a6c368aa88ec0f7be8585f6638292a8147987270))

## [0.1.0](https://github.com/gordonkjlee/openmemory/compare/v0.0.7...v0.1.0) (2026-04-13)


### Features

* **db:** schema v3-v4 and data access layer for knowledge pipeline ([801a582](https://github.com/gordonkjlee/openmemory/commit/801a5823b750bf30391bada889ac9c6d7024822c))
* **intelligence:** add consolidation pipeline, hybrid search, and MCP tools ([#38](https://github.com/gordonkjlee/openmemory/issues/38)) ([6c7d5ee](https://github.com/gordonkjlee/openmemory/commit/6c7d5ee5bbd09f49718fcbdce6170e57d876ce3e))
* **types:** extend data model and config for DIKW knowledge pipeline ([#30](https://github.com/gordonkjlee/openmemory/issues/30)) ([a05ef5a](https://github.com/gordonkjlee/openmemory/commit/a05ef5af535ae2f1f3649411fd722f25dd8bcff5))

## [0.0.7](https://github.com/gordonkjlee/openmemory/compare/v0.0.6...v0.0.7) (2026-04-05)


### Bug Fixes

* **db:** drop FK on session_events, add dual session columns ([#28](https://github.com/gordonkjlee/openmemory/issues/28)) ([7f4b9eb](https://github.com/gordonkjlee/openmemory/commit/7f4b9eb96bdae3acb9e08c8396bf71dca3c30ed2))

## [0.0.6](https://github.com/gordonkjlee/openmemory/compare/v0.0.5...v0.0.6) (2026-04-05)


### Features

* pin version in Quick Start and auto-update via release-please ([#21](https://github.com/gordonkjlee/openmemory/issues/21)) ([c95f262](https://github.com/gordonkjlee/openmemory/commit/c95f2623f5543bbd95e6d236717a3339e9abd041))
* upgrade better-sqlite3 to v12 with postinstall check ([#14](https://github.com/gordonkjlee/openmemory/issues/14)) ([a06bba0](https://github.com/gordonkjlee/openmemory/commit/a06bba0e43b0d8f6ab62ab5647b1f6fe36555de3))


### Bug Fixes

* **cli:** handle string chunks in stdin reader ([#22](https://github.com/gordonkjlee/openmemory/issues/22)) ([52a05fd](https://github.com/gordonkjlee/openmemory/commit/52a05fdb538635beaec4fc5f967e605c37762669))
* use block annotation for release-please version in README ([#27](https://github.com/gordonkjlee/openmemory/issues/27)) ([237fa30](https://github.com/gordonkjlee/openmemory/commit/237fa30a5773bd3bf4822b84b2c4266fdc40b3a4))

## [0.0.5](https://github.com/gordonkjlee/openmemory/compare/v0.0.4...v0.0.5) (2026-03-31)


### Features

* add session event logging with SQLite storage and CLI ([#3](https://github.com/gordonkjlee/openmemory/issues/3)) ([14853d8](https://github.com/gordonkjlee/openmemory/commit/14853d8d49eb7350f2314b46f1620b3b1cfc4e35))


### Bug Fixes

* add deterministic tiebreaker to getLatestSession query ([#7](https://github.com/gordonkjlee/openmemory/issues/7)) ([e3ac659](https://github.com/gordonkjlee/openmemory/commit/e3ac659f2ab0cbabe6579d618bb34aac831c0d31))
* make getLatestSession test deterministic with real delays ([#9](https://github.com/gordonkjlee/openmemory/issues/9)) ([0e1a0cb](https://github.com/gordonkjlee/openmemory/commit/0e1a0cb38344289884c9708e769a1e9ea5d8403d))

## [0.0.4](https://github.com/gordonkjlee/openmemory/compare/v0.0.3...v0.0.4) (2026-03-31)


### Bug Fixes

* make getLatestSession test deterministic with real delays ([#9](https://github.com/gordonkjlee/openmemory/issues/9)) ([0e1a0cb](https://github.com/gordonkjlee/openmemory/commit/0e1a0cb38344289884c9708e769a1e9ea5d8403d))

## [0.0.3](https://github.com/gordonkjlee/openmemory/compare/v0.0.2...v0.0.3) (2026-03-31)


### Bug Fixes

* add deterministic tiebreaker to getLatestSession query ([#7](https://github.com/gordonkjlee/openmemory/issues/7)) ([e3ac659](https://github.com/gordonkjlee/openmemory/commit/e3ac659f2ab0cbabe6579d618bb34aac831c0d31))

## [0.0.2](https://github.com/gordonkjlee/openmemory/compare/v0.0.1...v0.0.2) (2026-03-31)


### Features

* add session event logging with SQLite storage and CLI ([#3](https://github.com/gordonkjlee/openmemory/issues/3)) ([14853d8](https://github.com/gordonkjlee/openmemory/commit/14853d8d49eb7350f2314b46f1620b3b1cfc4e35))

## [0.0.1](https://github.com/gordonkjlee/openmemory/commits/v0.0.1) (2026-03-30)

### Features

- Project scaffold: package.json, tsconfig, vitest config
- MCP server entry point (src/index.ts) with stdio transport
- Server configuration types (DomainDef, TemporalConfig, ServerConfig)
- Smoke test suite
