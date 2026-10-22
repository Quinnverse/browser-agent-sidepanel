import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
export default defineConfig({plugins:[react()], base:'./', build:{outDir:'outputs/chrome-agent',emptyOutDir:true,rollupOptions:{input:{sidepanel:resolve('sidepanel.html'),'service-worker':resolve('src/background/service-worker.ts')},output:{entryFileNames: chunk=>chunk.name==='service-worker'?'service-worker.js':'assets/[name]-[hash].js'}}}});
