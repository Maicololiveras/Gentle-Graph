import {it} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {graphGuide} from '../lib/gentle-graph/index.ts';
import {formatGuide} from '../lib/gentle-graph/format.ts';

it('shows an exact Markdown section and its internal link in a docs-only checkout',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'markdown-guide-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.writeFileSync(path.join(root,'README.md'),['# Handbook',...Array(900).fill('intro'),'## Deployment','[settings](#options) [external](https://example.org)','```','## Not a section','```','### Options','example','## Next','end',''].join('\n'));
  const guide=graphGuide('documentation deployment',{projectRoot:root});
  assert.deepEqual(guide.recommendedModules,[]);
  assert.deepEqual(guide.relevantDocs,['README.md']);
  assert.match(formatGuide(guide),/^Docs: README\.md L902-908 → #options$/m);
});
