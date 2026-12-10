import { useState } from "react";
import { Download, FileWarning, FileX2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { displayCodePath, formatCodeBytes, type CodeFile } from "@/lib/project-code";
import { CodeViewState } from "./code-view-state";

export function CodeFilePreview({ file, rawUrl }: {
  file: Extract<CodeFile, { kind: "binary" | "too_large" }>;
  rawUrl: string;
}) {
  const [failed, setFailed] = useState(false);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const dimensions = natural ? ` · ${natural.width}×${natural.height} px` : "";
  // Small images (icons, favicons) scale up to a readable size without blurring.
  const scale = natural && Math.max(natural.width, natural.height) < 128
    ? 128 / Math.max(natural.width, natural.height, 1)
    : 1;
  const filename = displayCodePath(file.path.split("/").pop() ?? file.path);
  const size = formatCodeBytes(file.size);
  const download = (
    <Button variant="outline" size="sm" asChild>
      <a href={rawUrl} download={filename}>
        <Download /> Download
      </a>
    </Button>
  );
  const large = file.kind === "too_large";
  if (!large && !failed && /\.(png|jpe?g|gif|webp|avif|bmp|ico)$/i.test(file.path)) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-6">
        <div className="flex max-h-[60%] max-w-full items-center justify-center rounded-lg border border-border bg-[repeating-conic-gradient(var(--muted)_0%_25%,transparent_0%_50%)] bg-[length:16px_16px] p-4">
          <img
            src={rawUrl}
            alt={filename}
            className="max-h-full max-w-full object-contain"
            style={natural && scale > 1
              ? { width: natural.width * scale, height: natural.height * scale, imageRendering: "pixelated" }
              : undefined}
            onLoad={({ currentTarget }) => {
              setNatural({ width: currentTarget.naturalWidth, height: currentTarget.naturalHeight });
            }}
            onError={() => setFailed(true)}
          />
        </div>
        <p className="text-xs text-muted-foreground">{filename} · {size}{dimensions}</p>
        {download}
      </div>
    );
  }
  return (
    <CodeViewState
      icon={large ? FileWarning : FileX2}
      title={large ? "This file is too large to show" : "This file can't be shown here"}
      description={
        <>
          <span className="font-mono">{filename}</span>
          {large
            ? ` is ${size}. Files up to 1 MB open here.`
            : " isn't a text file. Download it to open it on your computer."}
        </>
      }
      action={download}
    />
  );
}
