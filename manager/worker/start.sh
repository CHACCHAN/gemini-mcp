#!/usr/bin/env bash
# 子コンテナ（worker）のエントリポイント。
# /app は mcps/<PJ> の bind mount、/workspace は対象プロジェクト、/data は runs/<PJ>。
set -euo pipefail

APP_DIR="/app"
PREINSTALLED_PKG="/opt/worker/package.json"
PREINSTALLED_MODS="${GDM_PREINSTALLED_NODE_MODULES:-/opt/worker/node_modules}"

if [[ -f "${APP_DIR}/package.json" ]]; then
  if [[ -f "${PREINSTALLED_PKG}" && -d "${PREINSTALLED_MODS}" && ! -d "${APP_DIR}/node_modules" ]] \
     && cmp -s "${APP_DIR}/package.json" "${PREINSTALLED_PKG}"; then
    echo "[worker] 事前インストール済みの依存関係を使用します（${PREINSTALLED_MODS}）"
  else
    pkg_sha="$(sha256sum "${APP_DIR}/package.json" | awk '{print $1}')"
    stamp_file="${APP_DIR}/node_modules/.pkg-sha256"
    if [[ ! -f "${stamp_file}" ]] || [[ "$(cat "${stamp_file}" 2>/dev/null || true)" != "${pkg_sha}" ]]; then
      echo "[worker] /app の依存関係をインストールします"
      (
        cd "${APP_DIR}"
        npm install --omit=dev --no-audit --no-fund
      )
      mkdir -p "${APP_DIR}/node_modules"
      printf '%s\n' "${pkg_sha}" > "${stamp_file}"

      # root でインストールされるため、ホスト側の所有者（/app の所有者）に合わせる
      owner="$(stat -c '%u:%g' "${APP_DIR}" 2>/dev/null || true)"
      if [[ "${owner}" =~ ^[0-9]+:[0-9]+$ && "${owner}" != "0:0" ]]; then
        chown -R "${owner}" "${APP_DIR}/node_modules" 2>/dev/null || true
        if [[ -f "${APP_DIR}/package-lock.json" ]]; then
          chown "${owner}" "${APP_DIR}/package-lock.json" 2>/dev/null || true
        fi
      fi
    fi
  fi
fi

if [[ ! -f "${APP_DIR}/src/index.mjs" ]]; then
  echo "[worker] エラー: ${APP_DIR}/src/index.mjs が見つかりません" >&2
  exit 1
fi

exec node "${APP_DIR}/src/index.mjs"
