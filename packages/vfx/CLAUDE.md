# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Monorepo Context

`@fils/vfx` lives at `packages/vfx` inside the `fils` Yarn workspaces monorepo (`packages/*`). It depends on sibling packages `@fils/gfx`, `@fils/io`, `@fils/math` and has `three` as a peer dependency.

Root-level scripts:

```bash
yarn clean        # removes all lib/ build outputs across packages
yarn build-all    # installs/builds a curated subset of packages in dependency order
```

This package:

```bash
yarn build        # tsc → lib/, then node postbuild.js (copies GLSL into lib/glsl)
yarn prepare      # runs build (fires on install / before publish)
```

There are no tests and no lint scripts.

## Build Specifics

- **`postbuild.js` is essential.** `tsc` does not touch `.glsl/.vert/.frag` files, so `postbuild.js` recursively copies `src/glsl/` → `lib/glsl/` after compilation. Any new shader directory must be reachable from `src/glsl/` or it won't ship.
- **Shaders are imported as strings but never bundled here.** Source uses `import frag from '../glsl/vfx/comp.frag'` etc. `src/{glsl,vert,frag}.d.ts` declare these modules so TS treats them as `string`, but `tsc` leaves the import paths intact. The package relies on the **consumer's bundler** (Vite/webpack with a GLSL/raw loader) to inline the shader files at the consumer's build time. Don't add a bundling step expecting the strings to be baked in.
- **`src/sim/**` is excluded** from compilation (`tsconfig.json`) and is not part of the public API.
- TS config is loose: `strict: false`, ES6 target/module. Public surface is whatever `src/main.ts` re-exports.

## Architecture

A ThreeJS post-processing / VFX toolkit. The core is a ping-pong render-target pipeline that runs a stack of shader passes over a rendered scene.

### Pipeline (`src/vfx/`)

- **`VFXPipeline`** — the central class (replaces the deprecated `RenderComposer`). Wraps a `three.WebGLRenderer`; owns three render targets (`sceneRT`, `front`, `back`), a fullscreen ortho quad, and an ordered `stack: RenderPass[]`.
  - `render(scene, camera)` renders the scene into `sceneRT`, then walks the **enabled** passes, ping-ponging `front`/`back` via `swapBuffers()`. The `read` getter returns `sceneRT` for the first pass and `front` thereafter (driven by the `firstPass` flag). The last pass renders to screen (`null` target) unless `neverToScreen` is set.
  - Auto-injects `cameraNear`/`cameraFar` uniforms into any pass that declares them.
  - `dispose()` disposes the three RTs **and** every pass in the stack.
  - Settings take an optional `type` (`TextureDataType`) — pass `HalfFloatType` for HDR-quality blur/glow/DoF without banding. Defaults to 8-bit.
- **`VFXRenderer`** — batteries-included renderer that wraps a `WebGLRenderer` + a `VFXPipeline` and wires the common stack (glow → dof → final → fxaa), each toggled via `enable*` flags / per-pass `.enabled`. Internal targets run at device-pixel resolution (`pixelRatio * scale`, capped by `pixelRatioCap`). Selective glow uses an MRT pre-pass: the scene is drawn into a 2-attachment `glowRT` (with cleared alpha) and `glowRT.texture[1]` feeds the `GlowPass` blur — so **enabling glow re-renders the scene once**. `dispose()` frees `glowRT` and the pipeline. *(`VFXRenderer2` is a `@deprecated` alias kept for one release; the old single-pass MRT `VFXRenderer` was removed in 0.3.0.)*
- **`CommonVFXPipeline`** — a leaner `VFXPipeline` subclass that wires DoF → FXAA → Final (no glow). Subclass `VFXPipeline` directly for fully custom stacks.

For selective glow on a custom material, run it through `initMaterial()` (injects the glow output: `layout(location = 1) out vec4 gGlow; gGlow = vec4(totalEmissiveRadiance, 1.0);`).

### Passes (`src/vfx/pipeline/`)

All extend **`RenderPass`** (base class): holds a `shader` (`RawShaderMaterial`/`ShaderMaterial`) and `enabled` flag. Two implementation modes (see the class doc comment): **simple** passes provide a shader with a `tInput` uniform and rely on the base `render()`, which binds `composer.read.texture` → `tInput` and `composer.depthTexture` → `tDepth` (when present) and draws the fullscreen quad; **custom** passes override `render()` entirely and manage their own targets (e.g. `BlurPass`, which does its own multi-pass ping-pong via `renderInternal`). The pipeline pre-filters on `enabled`, so `render()` doesn't re-check it. Concrete passes: `RenderPass`, `BlurPass`, `GlowPass`, `DoFPass`, `FXAAPass`, `LutPass`, `RetroPass`, `FinalPass`.

To add a pass: subclass `RenderPass`, supply a shader importing `glsl/fbo.vert` as the vertex shader plus a `.frag`, expose a `tInput` uniform, implement `setSize`, then `addPass()` it (or include it in a pipeline subclass) and re-export from `src/main.ts`.

### Shaders (`src/glsl/`)

- `fbo.vert` — shared fullscreen-quad vertex shader used by most passes.
- `glsl/vfx/` — per-pass fragment shaders + the compositor (`comp.*`); `glsl/vfx/material/` — emissive/glow material chunks.
- `glsl/lib/` — reusable chunks (`dither`, `rgbSplit`, `lut`, `luma`, `depth`) re-exported from `main.ts` as the `vfxShaders` object for consumers building custom materials.

### Materials (`src/vfx/materials/`)

`VFXBasicMaterials` and `MaterialUtils` — helpers for extending ThreeJS materials to participate in the VFX/glow pipeline.
