import fs from 'node:fs';
import path from 'node:path';
import {rootLayout,type GitLayout} from './clean-index.ts';

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

// Observe only ordinary filesystem-backed HEADs. Leave uncommon refs,
// alternate Git environments and unreadable metadata to Git itself.
export function diskHead(root:string): string | undefined {
  return nativeHead(rootLayout(root))?.head;
}

export function nativeHead(layout:GitLayout|undefined, looseOnly=false): {head:string;branch?:string}|undefined {
  if (!layout || process.env.GIT_NAMESPACE) return;
  try {
    const head=fs.readFileSync(path.join(layout.dir,'HEAD'),'utf8').trimEnd();
    if (oid.test(head)) return {head};
    const ref=head.match(/^ref: (refs\/heads\/[\w./-]+)$/)?.[1];
    if (!ref || ref.split('/').some(p=>!p || p.startsWith('.') || p.includes('..') || p.endsWith('.lock'))) return;
    const branch=ref.slice("refs/heads/".length);
    try {
      const loose=fs.readFileSync(path.join(layout.common,ref),'utf8').trimEnd();
      return oid.test(loose) ? {head:loose,branch} : undefined;
    } catch (error) {
      if (looseOnly || (error as NodeJS.ErrnoException).code!=='ENOENT') return;
    }
    for (const line of fs.readFileSync(path.join(layout.common,'packed-refs'),'utf8').split(/\r?\n/)) {
      const [hash,name]=line.split(' ');
      if (name===ref && oid.test(hash)) return {head:hash,branch};
    }
  } catch { /* Git remains authoritative on a missing or racing ref. */ }
}
