# Ring

This repo contains unofficial packages to enable interaction and automation with the majority of [Ring](https://ring.com/) products

## Troubleshooting Issues

If you are having issues, please look for related articles in the [wiki](https://github.com/dgreif/ring/wiki) and search existing [Issues](https://github.com/dgreif/ring/issues) before opening a new Issue/Discussion

## `ring-client-api`

The [ring-client-api](./packages/ring-client-api/) is a TypeScript package designed to be used by developers to create your own apps/programs which interact with Rings api

## `homebridge-ring`

[homebridge-ring](./packages/homebridge-ring/) allows users to easily integrate Ring products into Apple HomeKit via [homebridge](https://homebridge.io/)

## Using this fork (Salem874/ring)

This section is specific to this fork and is not sent upstream.

This fork carries fixes that are not yet in the published `homebridge-ring` (see `.changeset/` for the list). Until a fixed version is on npm, you can install a build of this fork on your Homebridge by hand. The plugin cannot be installed straight from GitHub: the built code is not committed, and it needs its sibling package `ring-client-api` from this same repo, so two package files (`.tgz`) are built and installed together.

On a computer with this repo checked out (Node 22.19+ and pnpm):

```sh
pnpm install
pnpm run build
mkdir -p ~/ring-fork && pnpm --dir packages/ring-client-api pack --pack-destination ~/ring-fork && pnpm --dir packages/homebridge-ring pack --pack-destination ~/ring-fork
```

Copy both files from `~/ring-fork` to the Homebridge machine, then on that machine (Homebridge Docker/hb-service installs: open the Homebridge UI terminal; the plugin folder is the Homebridge `node_modules`, normally `/var/lib/homebridge`):

```sh
cd /var/lib/homebridge
npm install --no-save ./ring-client-api-*.tgz ./homebridge-ring-*.tgz
```

Then restart Homebridge.

Things to know:

- **Camera streaming:** the `ffmpeg-for-homebridge` dependency fetches its own ffmpeg when installed. In a test install on macOS it was present and ran. On your Homebridge machine, check with `/var/lib/homebridge/node_modules/ffmpeg-for-homebridge/ffmpeg -version`; if it is missing, run `npm rebuild ffmpeg-for-homebridge` in the same folder or set `ffmpegPath` in the plugin settings.
- **Version number:** the files report the same version as the published beta (`15.0.0-beta.0`), so the Homebridge UI may offer an "update" that would replace this build. Do not accept it until upstream publishes the fixes.
- **Refresh token:** a token Ring has already rejected will not start working again. Create a new one yourself in the plugin settings ("Generate New Refresh Token"), save and restart.
- **Going back:** reinstall from npm with `npm install homebridge-ring@latest` in the same folder.
- Installing the files was tested in a clean folder only (the plugin loads on Node 26.14). It has not been tried on a real Homebridge machine or against real Ring devices.

## Examples

See the [examples directory](./packages/examples/) for examples using the `ring-client-api`. For a full project example, see https://github.com/dgreif/ring-client-example

## Credits

I'd like to give a big thanks to a number developers who have put a lot of hard work into analyzing the
Ring api and building similar libraries which were extremely valuable in my creation of this project. Thank you all
for your hard work!

- @davglass - https://github.com/davglass/doorbot - The original node project that proved we can interact with Ring's api
- @jimhigson - https://github.com/jimhigson/ring-api - A promisified api for Ring's original line of products
- @tchellomello - https://github.com/tchellomello/python-ring-doorbell - A python api which is widely used for Ring integrations
- @mrose17 - https://github.com/homespun/homebridge-platform-ring-video-doorbell - The original Ring camera homebridge plugin
- @codahq - Thanks for all your help debugging the Ring api
- @joeyberkovitz - Great discovery work on the Ring Alarm websockets api
