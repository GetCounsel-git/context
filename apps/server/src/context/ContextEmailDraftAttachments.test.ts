import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  cacheDraftAttachments,
  cachedAttachmentFiles,
  safeFileName,
} from "./ContextEmailDraftAttachments.ts";

describe("ContextEmailDraftAttachments", () => {
  it.effect("keeps a copy of inline and referenced files and hands them back by reference", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped();
      const source = path.join(root, "report.pdf");
      yield* fileSystem.writeFileString(source, "PDF bytes");
      const dir = path.join(root, "draft-1");

      const cached = yield* cacheDraftAttachments(fileSystem, path, dir, [
        { filename: "hello.txt", mimeType: "text/plain", content: btoa("Hello") },
        {
          filename: "report.pdf",
          mimeType: "application/pdf",
          content: `sha256:${"0".repeat(64)}:${source}`,
        },
        {
          filename: "gone.pdf",
          mimeType: "application/pdf",
          content: `sha256:${"0".repeat(64)}:${path.join(root, "missing.pdf")}`,
        },
      ]);
      expect(cached).toEqual([
        { filename: "hello.txt", mimeType: "text/plain", size: 5, cached: true },
        { filename: "report.pdf", mimeType: "application/pdf", size: 9, cached: true },
        { filename: "gone.pdf", mimeType: "application/pdf", size: 0, cached: false },
      ]);
      expect(yield* fileSystem.readFileString(path.join(dir, "0-hello.txt"))).toBe("Hello");

      const files = yield* cachedAttachmentFiles(fileSystem, path, dir, cached.slice(0, 2));
      expect(files?.map((file) => file.filename)).toEqual(["hello.txt", "report.pdf"]);
      expect(files?.[0]?.reference).toBe(
        "sha256:185f8db32271fe25f561a6fc938b2e264306ec304eda518007d1764826381969:" +
          path.join(dir, "0-hello.txt"),
      );
      // A file Context never got a copy of means a save would drop it.
      expect(yield* cachedAttachmentFiles(fileSystem, path, dir, cached)).toBeNull();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it("names copies safely", () => {
    expect(safeFileName("../../etc/passwd", 0)).toBe("0-_.._etc_passwd");
    expect(safeFileName("", 2)).toBe("2-attachment");
  });
});
