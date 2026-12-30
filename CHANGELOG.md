# Changelog

## [1.3.1](https://github.com/niieani/crabex/compare/v1.3.0...v1.3.1) (2026-12-30)


### Bug Fixes

* **proxy:** guard non-create WebSocket frames on bridged Responses sockets ([416b7ac](https://github.com/niieani/crabex/commit/416b7ac5973d38a07dd3f66b73472d3049bfc9e7))

## [1.3.0](https://github.com/niieani/crabex/compare/v1.2.2...v1.3.0) (2026-12-29)

### ⚠ BREAKING CHANGES

- Shared Login traffic is now stored and routed by default. Up to 1.2.2 it was neither. The host stores client prompts, your transformations run on client requests, and clients can use the host's model routes, which spend its configured API keys without showing them. To keep the old behavior, turn off Capture, Transform and Routes for Shared Login on the Connection page, or in the proxy config before you upgrade. See [Upgrading](https://github.com/niieani/crabex/blob/main/docs/upgrading.md#130-shared-login-traffic-is-stored-and-routed).

### Features

- let Shared Login clients use approved ChatGPT Apps ([b6d3041](https://github.com/niieani/crabex/commit/b6d304131e584e57c58ec401aaefe226049e3605))
- **proxy:** add capture, transform and route switches per entrance, and source targets ([439c8e8](https://github.com/niieani/crabex/commit/439c8e8bacfab4cf5d0e3362db311df9efc0d076))
- **proxy:** let Shared Login clients use approved ChatGPT Apps ([e7b6129](https://github.com/niieani/crabex/commit/e7b612934461286622b74b17e6888ec1d653c2e0))
- **proxy:** let the search broker use the Codex login with a fallback order ([0b30c78](https://github.com/niieani/crabex/commit/0b30c78d8b5a9f30e61b7a5ecc81982318181682))
- **proxy:** let the search broker use the Codex login with a fallback order ([c1b0493](https://github.com/niieani/crabex/commit/c1b0493b7fe765c7bf5288c9180253d0702dac73))
- **proxy:** send Shared Login traffic through the shared pipeline ([6b65dfe](https://github.com/niieani/crabex/commit/6b65dfee3364df95aa7a865b8df20016c5a7f534))
- **proxy:** send Shared Login traffic through the shared pipeline ([ee187db](https://github.com/niieani/crabex/commit/ee187db26d1d629597b01a658d564871af493aa5))
- switch capture, transformations and routes per entrance, and target transformations by source ([0fc796b](https://github.com/niieani/crabex/commit/0fc796b40d353319eb7a264df11d40842d9e6c31))
- **ui:** add the entrance switches, source filters and transformation targets ([5a8fda7](https://github.com/niieani/crabex/commit/5a8fda752eb0fbfbc33dd063840412640179cf78))
- **ui:** manage approved Apps for Shared Login ([0f16f0d](https://github.com/niieani/crabex/commit/0f16f0daeccf75a7cb6a014facfcf4e42bcf2bc4))
- **ui:** serve UI pages with a Content Security Policy ([b31955e](https://github.com/niieani/crabex/commit/b31955e2f181e7824f064067ab38fd66df1e2779))
- **ui:** show the source of captures and live requests ([b122fd8](https://github.com/niieani/crabex/commit/b122fd8c10356fafdc519978d602cdddfd79be55))

### Bug Fixes

- correct the localhost Codex setup for chatgpt_base_url ([b48d3ff](https://github.com/niieani/crabex/commit/b48d3ff2635a3ec2f3e424aca1a565d7bed2880a))
- **recording:** keep the snapshot cache and stats owner-only ([605ab7e](https://github.com/niieani/crabex/commit/605ab7e1305e7b131ff05958840a987ff8710f55))
- **recording:** keep the snapshot cache and stats owner-only ([3c3a3ca](https://github.com/niieani/crabex/commit/3c3a3caba537cf6e941322a80452ae1ec69ed1db))
- **ui:** stop the Connection page writing a chatgpt_base_url that breaks Codex ([7521b57](https://github.com/niieani/crabex/commit/7521b57d7afbcc3249935d5c04350df53e6f69cc))

### Documentation

- describe the shared pipeline, its switches and sources ([a08d817](https://github.com/niieani/crabex/commit/a08d817b2925c1746ea879f2c7b41e11abd9d4d7))

## [1.2.2](https://github.com/niieani/crabex/compare/v1.2.1...v1.2.2) (2026-12-20)

### Bug Fixes

- **proxy:** finish active live requests on WebSocket close and bound server stop ([3dbab7d](https://github.com/niieani/crabex/commit/3dbab7d64c1c9fdfa10d34b3726c3bf91ad204df))
- **service:** resolve symlinks in installed crabex launcher script ([490180c](https://github.com/niieani/crabex/commit/490180ce5d34a05a5716e9108f62a1ca6c9dd193))

## [1.2.1](https://github.com/niieani/crabex/compare/v1.2.0...v1.2.1) (2026-12-19)

### Bug Fixes

- **proxy:** keep routing-only Fast requests on the default native tier ([f8dc21b](https://github.com/niieani/crabex/commit/f8dc21b650181a2e6275edbdc6071026a31205db))
- **proxy:** preserve upstream Fast policy fetch errors ([25cd2cc](https://github.com/niieani/crabex/commit/25cd2ccaac3f461b9b0c9e3c0dc076e764df336f))

## [1.2.0](https://github.com/niieani/crabex/compare/v1.1.0...v1.2.0) (2026-12-18)

### Features

- add Gemini audio input, ignore configuration_update, refresh models fixture ([cb184a1](https://github.com/niieani/crabex/commit/cb184a1d1e7ff4ad1dbc0affbc88d5bc51ebbde8))
- add global Use Flex targets toggle and clarify active/skipped failover targets in UI ([5217409](https://github.com/niieani/crabex/commit/5217409cfc08a8622bd579ca2f90825b0ef54b2e))
- add multi-tier native-first failover, quota reset breakers, and target order UI ([300c409](https://github.com/niieani/crabex/commit/300c409b2170dc54cc008960a5ac75ad06a6dda8))
- add native Gemini route adapter (api: gemini) ([8a2509b](https://github.com/niieani/crabex/commit/8a2509b47fed6d9ee4f604b2434bc8d2ef695dab))
- add native savings estimate, streaming TTFT/throughput metrics, and vendor-neutral AGENTS rule ([d7041b3](https://github.com/niieani/crabex/commit/d7041b35f109f5b227a7670dc2268b16fe5fd6a4))
- **gemini:** support native Google Search grounding via web_search: translate ([c205f35](https://github.com/niieani/crabex/commit/c205f35ead942447d467a2fd66511c711501ea7b))
- map Fast service_tier to skip flex, add route pricing + Usage & Cost dashboard, and upstream hide toggle ([241ac94](https://github.com/niieani/crabex/commit/241ac943fa58ac801345a963b6d056fe4471a404))

### Bug Fixes

- omit disabled routes from /models and support Gemini search brokers ([4b16c43](https://github.com/niieani/crabex/commit/4b16c43210f567617b2029c4a4934609ba5ab473))
- **proxy:** refresh WS routes per turn, replay Gemini flex thought signatures, and add flex TTFT failover timeout ([94cbf41](https://github.com/niieani/crabex/commit/94cbf413257d3e47a2dbb5ccb69ad1e50f33df0a))
- **proxy:** strip Codex extensions and evict 501 stored responses on plaintext HTTP routes ([8804866](https://github.com/niieani/crabex/commit/8804866dcac331718847bde7dd7253b245c7ab3f))
- serve /usage as SPA route and enable scrolling on UsagePage ([e3be2c2](https://github.com/niieani/crabex/commit/e3be2c204d1efddb169b9b8e0e570e138584b32d))
- **shared-login:** renew the login when upstream rejects the token early ([#10](https://github.com/niieani/crabex/issues/10)) ([d175419](https://github.com/niieani/crabex/commit/d1754195cff802dbe229ae01aa111380f77c8747))

## [1.1.0](https://github.com/niieani/crabex/compare/v1.0.0...v1.1.0) (2026-11-22)

### Features

- **service:** run the background service under systemd on Linux ([#8](https://github.com/niieani/crabex/issues/8)) ([25d9600](https://github.com/niieani/crabex/commit/25d96009563945522e3f79ae146ef0f9526a9fbf))
- Shared Login mode for other Codex instances ([#3](https://github.com/niieani/crabex/issues/3)) ([8fe80bc](https://github.com/niieani/crabex/commit/8fe80bce0202f1d3981450d9d93bdcdb6563043e))

### Bug Fixes

- **service:** guard the suggested CODEX_CA_CERTIFICATE export ([#7](https://github.com/niieani/crabex/issues/7)) ([a198337](https://github.com/niieani/crabex/commit/a1983379febbe75841726477706d0dec3c9b9765))

## 1.0.0 (2026-11-18)

### Features

- add OAuth context audit proxy ([4241861](https://github.com/niieani/crabex/commit/4241861f4c2feb503b1a145f5080dca419d4b153))
- bake in a models fixture with pins and route templates ([baeb97e](https://github.com/niieani/crabex/commit/baeb97ebd8e32a359a9516903b36c87d713be764))
- bridge WebSocket response.create to HTTP-only upstreams ([989c35b](https://github.com/niieani/crabex/commit/989c35bea0ebdb35b6b95861b942c5aa95a8ea7c))
- build context inspector UI ([349c532](https://github.com/niieani/crabex/commit/349c5327fe481155d28862c21109db18c8e1824e))
- classify stable context boundaries ([02924f7](https://github.com/niieani/crabex/commit/02924f77f35d469214b1dda65681140d2c547b4b))
- Codex setup tab with fenced config.toml toggles ([ff12a7a](https://github.com/niieani/crabex/commit/ff12a7a2e23fe78ed357152d12c3553f2488e67f))
- collapse model/request twin parts and diff routed models against templates ([92f630d](https://github.com/niieani/crabex/commit/92f630da3ef1f3c5a348023812a73ba125f79fad))
- expose context API and rewrite requests ([4be3cc6](https://github.com/niieani/crabex/commit/4be3cc6129676fe8882100b61341737ae9cacf28))
- improve context capture observability ([2142536](https://github.com/niieani/crabex/commit/2142536abd04100ad9ec62eb8ff7d9475f9219ae))
- inspect complete transformation effects ([37207aa](https://github.com/niieani/crabex/commit/37207aa7f4aabe4ba5a69368caa2ef734160437b))
- latch capture retention per codex thread ([7677928](https://github.com/niieani/crabex/commit/7677928cd49b4fc089ac8d7692210ee2b6f4ceae))
- make transformations non-blocking ([96dc62d](https://github.com/niieani/crabex/commit/96dc62dc9c44729717a9c9d4e89917c9d830e365))
- model and transform captured context ([54029c7](https://github.com/niieani/crabex/commit/54029c7b011e146ca6161abe654b27c3af9187f9))
- multi-target model routes with retry, failover, and circuit breakers ([e21b0dc](https://github.com/niieani/crabex/commit/e21b0dcb989e669f64d6b99319f8bd3a4ec9dff8))
- observe upstream models/bundle and adjust model fields per slug ([02ebe6d](https://github.com/niieani/crabex/commit/02ebe6d5837b0ac1436a902035120fd991cb2d6a))
- prepare Crabex 1.0.0 npm and Homebrew distribution ([94828fb](https://github.com/niieani/crabex/commit/94828fb6e85788c0254fd5ff15c60448fd15d998))
- **proxy:** add opt-in routed agent tools for native parents ([aa0be19](https://github.com/niieani/crabex/commit/aa0be19824899cc22074f9b16551c7f244f4a232))
- **proxy:** broker Anthropic web search through Responses routes ([8c802aa](https://github.com/niieani/crabex/commit/8c802aadaa70335e62c39fce813aeddbb2d08d69))
- **proxy:** classify routed agent handoffs and steer native delegation ([138f04a](https://github.com/niieani/crabex/commit/138f04abc52fd516229a239df14bdd40866b398e))
- **proxy:** continue stored model responses across transports ([97cdca7](https://github.com/niieani/crabex/commit/97cdca788142f96c2128200119ceaaf3cc8d7d1e))
- **proxy:** enforce per-route tool policy ([7aabda4](https://github.com/niieani/crabex/commit/7aabda4c0fc3703a19380eb6dbb86d929805cf13))
- **proxy:** expose native spawn slots and optional catalog ordering ([b12b4e2](https://github.com/niieani/crabex/commit/b12b4e2df165dac3f0de7684a59049d44739bc7b))
- **proxy:** persist routed continuation state across restarts ([68f88fd](https://github.com/niieani/crabex/commit/68f88fdf5dcfc061620d00c5ea8ddaf180d8ca75))
- **proxy:** preserve Fireworks native web search replay ([6196c65](https://github.com/niieani/crabex/commit/6196c65c8ff2c5f6a864d39ea278e0196247b6bc))
- **proxy:** preserve transformable context identity ([4dee48f](https://github.com/niieani/crabex/commit/4dee48f273b9de7a4984e2457de97224c79ef2a8))
- **proxy:** support plaintext V2 handoff on custom routes ([6cf5145](https://github.com/niieani/crabex/commit/6cf51453d11e74499b1233351245b20582a04862))
- **proxy:** target exact tool JSON values ([9fad15e](https://github.com/niieani/crabex/commit/9fad15e16f6fc584a74d5cbe7180846e9f5a0595))
- **proxy:** translate client tool discovery on routed models ([9e46800](https://github.com/niieani/crabex/commit/9e46800e42cc1ab49172a7846118ebe13b7a1a31))
- **proxy:** translate Fireworks custom tools ([83e0503](https://github.com/niieani/crabex/commit/83e0503a8505a2127ed4096acc0507c1d92f1389))
- record routing decisions in captures and surface them in the UI ([b13f1ef](https://github.com/niieani/crabex/commit/b13f1ef45b62e1ca47550a5a11c0f1c82008c6e2))
- **server:** serve the web UI on the Bun proxy port ([f67bb4e](https://github.com/niieani/crabex/commit/f67bb4e664d680a0281258c785d838db58199c7f))
- surface route targets and circuit-breaker state ([fcdf732](https://github.com/niieani/crabex/commit/fcdf732869f5a3a7c4bde73c0fcec2c5d9123fed))
- **tooling:** finish single-port Relaydeck development and branding ([632cc7f](https://github.com/niieani/crabex/commit/632cc7fa5eca3e12e8830af37603b5aec694cfe6))
- UI-editable model routes and config bundle override ([ea3684a](https://github.com/niieani/crabex/commit/ea3684a71dc921d9bf8c5a3117cb7a89e8511d91))
- **ui:** add context controls ([028506a](https://github.com/niieani/crabex/commit/028506a02cb574079ce2811a7f36d8197a75aca5))
- **ui:** edit route handoff and delegation guidance ([f957aec](https://github.com/niieani/crabex/commit/f957aece893b7a6ee8ebe5edd76181327752a29f))
- **ui:** edit routed model capabilities ([715789c](https://github.com/niieani/crabex/commit/715789cc2c07b45451f2b70c4c5228ae3cc48f64))
- **ui:** highlight fenced markdown code ([9f1bdf4](https://github.com/niieani/crabex/commit/9f1bdf453fc6261cc2a7c274f8590f35fa231104))
- **ui:** introduce Relaydeck and redesign the agent workspace ([e16e697](https://github.com/niieani/crabex/commit/e16e69741848a64420b4174cddd7ab3a4324588d))
- **ui:** make context editor read-only ([026815b](https://github.com/niieani/crabex/commit/026815bf3cf2fc9aa6a7c92f57bd064a3b869f1d))
- **ui:** preview transformations on captured context ([ee808e0](https://github.com/niieani/crabex/commit/ee808e0238551526e65db67d209fe3f549bf3ee3))
- **ui:** reorder model routes by priority ([c6ddc30](https://github.com/niieani/crabex/commit/c6ddc3004f0c34fccf4f0e5f2c841dd5015e8d9f))
- **ui:** resolve JSON selections to typed paths ([ae6b0ba](https://github.com/niieani/crabex/commit/ae6b0ba253c52a4de055c9bbdd22388d4ac4c601))
- **ui:** show native spawn slots and catalog order control ([cbbacb2](https://github.com/niieani/crabex/commit/cbbacb25b9746b1f2697e46e0fd04c6a6c58c3e4))
- unify upstream model strings into the context catalog ([7857e78](https://github.com/niieani/crabex/commit/7857e785d09489021a837be1de779005f2dd1631))

### Bug Fixes

- answer bridged generate:false warmups locally ([8188919](https://github.com/niieani/crabex/commit/8188919888761372937ef3746098bc4c74455465))
- **anthropic:** preserve unsolicited Desktop agent context ([#4](https://github.com/niieani/crabex/issues/4)) ([b03e99b](https://github.com/niieani/crabex/commit/b03e99b6981e0e300b5afd62f6fdcbccdba9f29a))
- blank response.id on bridged streams so Codex never chains ([f01abcd](https://github.com/niieani/crabex/commit/f01abcd28fb7794164983b3a71b0ed61274088b4))
- format generated release notes before CI ([1c96036](https://github.com/niieani/crabex/commit/1c96036dd630ad83cf0b4b08cc240925eb0279ef))
- keep base_instructions mirror in sync with model-layer edits ([5e8e861](https://github.com/niieani/crabex/commit/5e8e861f80a4b6f7d3d2a4f421c96265c3b50dc9))
- keep payload order when collapsing model twins ([9e406c7](https://github.com/niieani/crabex/commit/9e406c705e23b3bbec107ed99d939baa8dba31b1))
- preserve ChatGPT device-check cookies and service CA trust ([#6](https://github.com/niieani/crabex/issues/6)) ([c3f24de](https://github.com/niieani/crabex/commit/c3f24ded64db7aaaf1fe4ecbf1610dd58bed6e76))
- **proxy:** bridge routed agents on encrypted Responses routes ([de75a22](https://github.com/niieani/crabex/commit/de75a220a092bde076044a02aed290dd05846be9))
- **proxy:** mark only converted collaboration calls as plaintext ([640c704](https://github.com/niieani/crabex/commit/640c7049843ab1b28ef96ff2f625e08424dcc2c5))
- **proxy:** preserve context order during previews ([b31e4a3](https://github.com/niieani/crabex/commit/b31e4a37963fac017eb52c9d873e621cb1307df1))
- **proxy:** preserve legacy tool allowlists and passed discovery ([e2d1f33](https://github.com/niieani/crabex/commit/e2d1f3361171e9bcbe95f714760200eec9a05bd4))
- **proxy:** preserve legacy tool omission visibly ([964e696](https://github.com/niieani/crabex/commit/964e69626298ce9f307e84d2e478617380b1da18))
- **proxy:** preserve same-family reasoning replay ([b4a7bfe](https://github.com/niieani/crabex/commit/b4a7bfe5cf10600f373c50992bfdaddcdf767f01))
- **proxy:** redact broker upstream failures from activity ([183df55](https://github.com/niieani/crabex/commit/183df559e76b94d51d539a453848889b7c50182b))
- **proxy:** resolve routed agent targets from caller path ([c393244](https://github.com/niieani/crabex/commit/c3932448ebf12555263b958e631a4b3f7df2ff7b))
- **proxy:** stream brokered Anthropic rounds as events arrive ([2084118](https://github.com/niieani/crabex/commit/208411868dc5df96343c665e597dcf83d3629cbe))
- **proxy:** support mixed-provider V2 agent trees ([c45aaf8](https://github.com/niieani/crabex/commit/c45aaf82f9e5599c73ceb0703c851084e28b8c64))
- search catalog parts by name, path, and identifier ([b458b38](https://github.com/niieani/crabex/commit/b458b3818689aef4b14117b97e98228dd85acb7d))
- **service:** publish a stable Codex CA bundle link ([60459d2](https://github.com/niieani/crabex/commit/60459d274ce8659647fac50aa1bcb0a5d7755184))
- **service:** publish managed CA after readiness and prune old bundles ([b21f69c](https://github.com/niieani/crabex/commit/b21f69c83fc0b87c2881429e75ef0788655bb3b8))
- **service:** republish the managed Codex CA bundle after login ([95bb32e](https://github.com/niieani/crabex/commit/95bb32e6658498f88a6685c20d7b90c71698ed95))
- **service:** retain recent CA bundles for seven days ([fe6b0ed](https://github.com/niieani/crabex/commit/fe6b0ed7b5da502ee0f52b3f3c2597f5c5ca2d7c))
- **ui:** add scoped tool controls ([f7d7aaa](https://github.com/niieani/crabex/commit/f7d7aaac98f63267dda2d0db01a387e50f63ce96))
- **ui:** keep transformed context controllable ([d9326e7](https://github.com/niieani/crabex/commit/d9326e7b70a7a5bbacd63ae53f2a986305c29cb1))
- **ui:** restrict search broker selectors to eligible routes ([977b3f0](https://github.com/niieani/crabex/commit/977b3f001927be0ce3c5be54ec0e1ecd898df021))

### Performance Improvements

- **captures:** index snapshots and reuse archive work ([89ac8b0](https://github.com/niieani/crabex/commit/89ac8b0997016f507488dc930e0d9659547ca585))
