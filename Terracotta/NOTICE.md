# Terracotta native component

The native library is rebuilt in GitHub Actions from:

- Terracotta: `burningtnt/Terracotta` commit `694980b02c9ef3c4511f830e6554e3f12b42aef1` (AGPL-3.0; see the packaged license).
- EasyTier: `burningtnt/EasyTier` commit `66c82d0a99ae6733463e37eaa3b8c91f584c4689` (LGPL-3.0; see the packaged license).

The upstream Terracotta Cargo manifest tracked EasyTier's moving `main` branch. The build patch pins the matching `v2.5.0-terracotta.2` source revision, tracks the host/guest session worker loops and parallel public-node fetch, and joins the Minecraft scanner, fake LAN server and guest client-session workers on Drop before the VPN descriptor is released. Its stop-and-wait timeout bounds tracked worker draining; established EasyTier teardown still uses its synchronous native join.

The patch itself is maintained at `scripts/patch_terracotta_native.py`; the four Android ABI libraries are rebuilt by `.github/workflows/build.yml`. The launcher app version is not changed by this native maintenance build.
