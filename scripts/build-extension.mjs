import {build} from 'esbuild';
import {copyFile,mkdir} from 'node:fs/promises';
await mkdir('outputs/chrome-agent',{recursive:true});
await build({entryPoints:['src/content/content-script.ts'],bundle:true,format:'iife',target:'chrome116',outfile:'outputs/chrome-agent/content.js',minify:true});
await copyFile('manifest.json','outputs/chrome-agent/manifest.json');
console.log('可加载扩展：outputs/chrome-agent');
