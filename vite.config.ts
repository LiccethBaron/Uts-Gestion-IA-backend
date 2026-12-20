import { defineConfig } from 'vite';
import { VitePluginNode } from 'vite-plugin-node';

export default defineConfig({
    server: {
        port: 4173,
    },
    plugins: [
        ...VitePluginNode({
            adapter: 'express',
            appPath: './src/server.ts',
            exportName: 'viteNodeApp',
            tsCompiler: 'vite',
            outputFormat: 'esm',
        }),
    ],
});
