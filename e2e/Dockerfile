# The released QAuth server image with this plugin added the way an operator
# adds it (QAuth's docs: operate/images, "Add a plugin to the image"). The
# plugin is the tarball `npm pack` made of this checkout, the same file npm
# would publish; run.sh puts it at .work/plugin.tgz.
#
# The plugin is installed nested, so it brings its own copy of the plugin SDK,
# without its peer dependencies, so it uses the server's zod, and without
# install scripts. An operator installs a released version from a lockfile
# with `npm ci`; this test installs the tarball it has just packed.
ARG QAUTH_IMAGE=ghcr.io/qauth-labs/qauth/auth-server:0.4.0@sha256:77b634ca32958d9e1fe1964691ea9fa04594a1e40a38131777337481482a6784

FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS plugin
WORKDIR /plugin
COPY .work/plugin.tgz /tmp/plugin.tgz
RUN npm init --yes > /dev/null \
 && npm install --omit=dev --omit=peer --install-strategy=nested --ignore-scripts /tmp/plugin.tgz

FROM ${QAUTH_IMAGE}
COPY --from=plugin --chown=nodejs:nodejs \
  /plugin/node_modules/@qauth-labs/plugin-github \
  /app/node_modules/@qauth-labs/plugin-github
