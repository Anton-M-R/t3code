import { ETRA_APP_ID, ETRA_PRODUCT_NAME } from "../../apps/desktop/src/app/etraBuild.ts";

/** Turns the official Mac config into the local ETRA Workbench one. */
export function toEtraBuildConfig(config: Record<string, unknown>): Record<string, unknown> {
  const { protocols: _protocols, ...mac } = config.mac as Record<string, unknown>;
  const { CFBundleDocumentTypes: _documentTypes, ...extendInfo } = mac.extendInfo as Record<
    string,
    unknown
  >;
  return {
    ...config,
    appId: ETRA_APP_ID,
    productName: ETRA_PRODUCT_NAME,
    artifactName: "ETRA-Workbench-${version}-${arch}.${ext}",
    // Without a feed the packaged updater turns itself off.
    publish: null,
    mac: { ...mac, extendInfo },
  };
}
