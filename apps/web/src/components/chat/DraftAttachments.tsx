/** The files that go out with a draft, one row each, as the iOS app lists them. */
import { useGT } from "gt-react";
import { FileTextIcon, PaperclipIcon, XIcon } from "lucide-react";
import { useRef, useState } from "react";

import { cn } from "~/lib/utils";

import { AttachmentFilePreview } from "../files/AttachmentFilePreview";
import { FileSurfaceFailure, FileSurfaceLoading } from "../files/fileSurfaceChrome";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogTitle } from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import excelIcon from "./file-types/excel.png";
import pdfIcon from "./file-types/pdf.png";
import powerPointIcon from "./file-types/powerpoint.png";
import wordIcon from "./file-types/word.png";

const ICONS: Record<string, string> = {
  doc: wordIcon,
  docx: wordIcon,
  xls: excelIcon,
  xlsx: excelIcon,
  ppt: powerPointIcon,
  pptx: powerPointIcon,
  pdf: pdfIcon,
};

/** What Counsel hands over to show; the iOS app opens the same ones. */
const OPENS = /\.(?:docx|pdf|png|jpe?g|gif|webp|heic|heif|txt|md|markdown)$/iu;

const ROW = "flex min-w-0 items-center rounded-lg bg-foreground/[0.07] text-xs leading-4.5";

const formatSize = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : bytes >= 1024
      ? `${Math.round(bytes / 1024)} KB`
      : `${bytes} B`;

interface DraftFile {
  /** What Counsel knows it by; without one it can't be opened or removed. */
  readonly id?: string | undefined;
  readonly name: string;
  readonly size?: number;
}

/** Null when it couldn't be read. */
async function readDraftFile(file: DraftFile) {
  if (file.id === undefined) return null;
  const result = await window.desktopBridge
    ?.contextCloud?.({ type: "draftFile", fileId: file.id })
    .catch(() => null);
  return result?.type === "draftFile"
    ? new File([new Uint8Array(result.data)], file.name, { type: result.mimeType })
    : null;
}

export function DraftAttachments({
  files,
  editing,
}: {
  files: ReadonlyArray<DraftFile>;
  /** Set while files can be added and taken off. */
  editing?:
    | {
        readonly busy: boolean;
        readonly attaching: boolean;
        readonly confirmRemoval: string;
        readonly onAttach: (files: ReadonlyArray<File>) => void;
        readonly onRemove: (id: string) => void;
      }
    | undefined;
}) {
  const gt = useGT();
  const picker = useRef<HTMLInputElement>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [opened, setOpened] = useState<{
    readonly file: DraftFile;
    readonly content: File | "loading" | "failed";
  } | null>(null);
  const [showing, setShowing] = useState(false);

  const open = (file: DraftFile) => {
    const loading = { file, content: "loading" } as const;
    setOpened(loading);
    setShowing(true);
    void readDraftFile(file).then((content) =>
      // Another file may have been opened since.
      setOpened((now) => (now === loading ? { file, content: content ?? "failed" } : now)),
    );
  };

  if (files.length === 0 && editing === undefined) return null;
  return (
    <div className="flex flex-col items-start gap-2 px-3.5 pb-2.5">
      {files.length > 0 ? (
        <>
          <p className="text-xs font-medium text-foreground/35">{gt`Attachments`}</p>
          <ul aria-label={gt`Attachments`} className="flex w-full flex-col gap-2">
            {files.map((file, index) => {
              const { id, name, size = 0 } = file;
              if (editing !== undefined && id !== undefined && id === removing) {
                return (
                  <li key={id} className={cn(ROW, "gap-1 py-1 ps-2.5 pe-1")}>
                    <span className="me-auto min-w-0 text-foreground/70">
                      {editing.confirmRemoval}
                    </span>
                    <Button size="xs" variant="ghost-muted" onClick={() => setRemoving(null)}>
                      {gt`Cancel`}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      disabled={editing.busy}
                      onClick={() => {
                        setRemoving(null);
                        editing.onRemove(id);
                      }}
                    >
                      <span className="text-destructive-foreground">{gt`Remove`}</span>
                    </Button>
                  </li>
                );
              }
              const dot = name.lastIndexOf(".");
              const icon = ICONS[name.slice(dot + 1).toLowerCase()];
              // A long name loses its middle, so its ending still says what it is.
              const tail = dot > 0 ? Math.max(0, dot - 6) : name.length;
              const row = (
                <>
                  {icon === undefined ? (
                    <FileTextIcon className="size-4.5 shrink-0 text-foreground/45" aria-hidden />
                  ) : (
                    <img src={icon} alt="" className="size-4.5 shrink-0 object-contain" />
                  )}
                  <span className="flex min-w-0">
                    <span className="truncate whitespace-pre">{name.slice(0, tail)}</span>
                    <span className="shrink-0 whitespace-pre">{name.slice(tail)}</span>
                  </span>
                  {size > 0 ? (
                    <span className="ms-auto shrink-0 font-normal text-muted-foreground tabular-nums">
                      {formatSize(size)}
                    </span>
                  ) : null}
                </>
              );
              const layout =
                "flex min-w-0 flex-1 items-center gap-2 rounded-lg px-2.5 py-2 text-start font-medium text-foreground";
              return (
                <li key={id ?? `${index}-${name}`} className={ROW}>
                  {id === undefined ? (
                    <span className={layout}>{row}</span>
                  ) : (
                    <button
                      type="button"
                      aria-label={gt`Open ${{ name }}`}
                      disabled={!OPENS.test(name)}
                      className={cn(
                        layout,
                        "cursor-pointer hover:bg-foreground/[0.05] focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50",
                      )}
                      onClick={() => open(file)}
                    >
                      {row}
                    </button>
                  )}
                  {editing !== undefined && id !== undefined ? (
                    <Button
                      size="icon-xs"
                      variant="ghost-muted"
                      className="mx-1"
                      aria-label={gt`Remove ${{ name }}`}
                      disabled={editing.busy}
                      onClick={() => setRemoving(id)}
                    >
                      <XIcon />
                    </Button>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </>
      ) : null}
      {editing === undefined ? null : (
        <>
          <input
            ref={picker}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => {
              const picked = Array.from(event.currentTarget.files ?? []);
              // So the same file can be picked again.
              event.currentTarget.value = "";
              if (picked.length > 0) editing.onAttach(picked);
            }}
          />
          <Button
            size="xs"
            variant="secondary"
            disabled={editing.busy}
            onClick={() => picker.current?.click()}
          >
            {editing.attaching ? <Spinner size="xs" tone="muted" aria-hidden /> : <PaperclipIcon />}
            {gt`Attach`}
          </Button>
        </>
      )}
      <Dialog open={showing} onOpenChange={setShowing}>
        <DialogPopup
          className="h-[min(85dvh,56rem)] max-w-5xl overflow-hidden"
          closeButtonSize="icon-xs"
          showCloseButton={!(opened?.content instanceof File)}
        >
          <DialogTitle className="sr-only">{opened?.file.name}</DialogTitle>
          {opened === null ? null : opened.content === "loading" ? (
            <FileSurfaceLoading />
          ) : opened.content === "failed" ? (
            <FileSurfaceFailure
              message={gt`Couldn't open this file.`}
              onRetry={() => open(opened.file)}
            />
          ) : (
            <AttachmentFilePreview
              name={opened.file.name}
              mimeType={opened.content.type}
              sizeBytes={opened.content.size}
              file={opened.content}
              onClose={() => setShowing(false)}
            />
          )}
        </DialogPopup>
      </Dialog>
    </div>
  );
}
