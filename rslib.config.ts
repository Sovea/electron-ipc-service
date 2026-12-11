import { defineConfig } from '@rslib/core';

export default defineConfig({
  lib: [
    {
      bundle: false,
      dts: true,
      format: 'esm',
      output: {
        distPath: {
          root: './dist',
        },
      },
      syntax: 'es2022',
    },
    {
      autoExtension: true,
      bundle: false,
      dts: {
        autoExtension: true,
      },
      format: 'cjs',
      output: {
        distPath: {
          root: './dist',
        },
      },
      syntax: 'es2022',
    },
  ],
});
