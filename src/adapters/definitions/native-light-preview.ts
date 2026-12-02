import { previewClaude } from "./native-cli-preview-claude.ts";
import { previewCodex } from "./native-cli-preview-codex.ts";
import { previewJcode } from "./native-cli-preview-jcode.ts";
import type { NativePreviewBuilder } from "./native-cli-preview-common.ts";

const lightPreviews: Readonly<Partial<Record<string, NativePreviewBuilder>>> = Object.freeze({ claude: previewClaude, codex: previewCodex, jcode: previewJcode });

export function lightNativePreview(tool: string): NativePreviewBuilder | undefined {
  return Object.hasOwn(lightPreviews, tool) ? lightPreviews[tool] : undefined;
}
