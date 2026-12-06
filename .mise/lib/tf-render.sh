# shellcheck shell=bash
# Shared by tf:render and tf:render-check. Source it, do not run it.
#
# render_stacks <dest>: copy each synthesized stack from cdktf.out/ into <dest>/<stack>/.
# Copies cdk.tf.json and the assets it names. .terraform/ state and lock files stay
# local. Run from infra/cdktn.
render_stacks() {
  local dest="$1" stack name file
  for stack in cdktf.out/stacks/*/; do
    name=$(basename "${stack}")
    mkdir -p "${dest}/${name}"
    cp "${stack}cdk.tf.json" "${dest}/${name}/cdk.tf.json"
    # cdktn writes no final newline, and editorconfig requires one.
    file="${dest}/${name}/cdk.tf.json"
    if [ "$(tail -c1 "${file}" | od -An -c | tr -d ' ')" != '\n' ]; then
      printf '\n' >>"${file}"
    fi
    if [ -d "${stack}assets" ]; then
      mkdir -p "${dest}/${name}/assets"
      cp -a "${stack}assets/." "${dest}/${name}/assets"
    fi
  done
}
