import type { RepositoryDirectoryData, RepositoryFileData } from '@overlord/contract';
import { FileText, Folder } from 'lucide-react';
import { useState } from 'react';

import { Button } from '@/components/ui/button';

import { type Binding, readData, readProblem, useRead } from './git-reads.ts';

export function ReadNotice({ message }: { message: string | null }) {
  return message ? (
    <p role="status" className="text-sm text-muted-foreground">
      {message}
    </p>
  ) : null;
}

export function TextPreview({ text }: { text: string }) {
  return (
    <pre className="overflow-auto whitespace-pre-wrap break-all rounded-md border bg-muted/30 p-3 font-mono text-xs">
      {text}
    </pre>
  );
}

export function FilesView({ projectId, binding }: { projectId: string; binding: Binding }) {
  const [folder, setFolder] = useState('');
  const [pages, setPages] = useState([0]);
  const [file, setFile] = useState<string | null>(null);
  const directoryRead = useRead(projectId, {
    ...binding,
    operation: 'list_directory',
    relativePath: folder,
    offset: pages.at(-1)!
  });
  const fileRead = useRead(
    projectId,
    file ? { ...binding, operation: 'read_file', relativePath: file } : null
  );
  const directory = readData<RepositoryDirectoryData>(directoryRead);
  const content = readData<RepositoryFileData>(fileRead);

  function openFolder(relativePath: string) {
    setFolder(relativePath);
    setPages([0]);
    setFile(null);
  }

  return (
    <div className="flex min-h-0 flex-1 flex-wrap">
      <section
        aria-label="Directory"
        className="flex min-w-0 flex-[1_1_280px] flex-col gap-3 border-r p-4"
      >
        <div className="flex flex-wrap items-center gap-2">
          {folder && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => openFolder(folder.split('/').slice(0, -1).join('/'))}
            >
              Up
            </Button>
          )}
          <span className="min-w-0 flex-1 break-all font-mono text-xs">
            {folder || 'Resource root'}
          </span>
          <Button
            variant="outline"
            size="sm"
            disabled={directoryRead.isFetching}
            onClick={() => {
              setFile(null);
              openFolder(folder);
              if (pages.length === 1) void directoryRead.refetch();
            }}
          >
            Refresh directory
          </Button>
        </div>
        {directoryRead.isFetching ? (
          <p role="status">Reading directory…</p>
        ) : (
          <ReadNotice message={readProblem(directoryRead)} />
        )}
        {directory && (
          <>
            {directory.entries.length === 0 && (
              <p className="text-muted-foreground">No readable entries on this page.</p>
            )}
            <ul className="min-h-0 flex-1 overflow-auto">
              {directory.entries.map(entry => (
                <li key={entry.relativePath}>
                  <button
                    type="button"
                    className="flex w-full items-center gap-2 rounded px-2 py-1 text-left hover:bg-muted aria-pressed:bg-muted"
                    aria-pressed={entry.type === 'file' ? file === entry.relativePath : undefined}
                    onClick={() =>
                      entry.type === 'directory'
                        ? openFolder(entry.relativePath)
                        : setFile(entry.relativePath)
                    }
                  >
                    {entry.type === 'directory' ? (
                      <Folder size={15} className="shrink-0" />
                    ) : (
                      <FileText size={15} className="shrink-0" />
                    )}
                    <span className="min-w-0 break-all">{entry.name}</span>
                  </button>
                </li>
              ))}
            </ul>
            <div className="flex gap-2">
              {pages.length > 1 && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setPages(pages.slice(0, -1));
                    setFile(null);
                  }}
                >
                  Previous page
                </Button>
              )}
              {directory.nextOffset !== null && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    setPages([...pages, directory.nextOffset!]);
                    setFile(null);
                  }}
                >
                  Next page
                </Button>
              )}
            </div>
            {directoryRead.data?.truncated && <p>Directory scan limit reached.</p>}
          </>
        )}
      </section>
      <section
        aria-label="File preview"
        className="flex min-w-0 flex-[2_1_360px] flex-col gap-2 p-4"
      >
        {!file && <p className="text-muted-foreground">Choose a file to preview it.</p>}
        {file && (
          <>
            <h3 className="break-all font-mono text-sm font-medium">{file}</h3>
            {fileRead.isFetching && <p role="status">Reading file…</p>}
            <ReadNotice message={readProblem(fileRead)} />
            {content && (
              <>
                {fileRead.data?.truncated && <p>Showing a truncated preview.</p>}
                {content.content ? (
                  <TextPreview text={content.content} />
                ) : (
                  <p>This file is empty.</p>
                )}
              </>
            )}
          </>
        )}
      </section>
    </div>
  );
}
