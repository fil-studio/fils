import { Camera, RenderTarget, Scene, WebGPURenderer, WebGPURendererParameters } from "three/webgpu";
import { GLDOMLayer, GLRenderParameters } from "../gl/GLDOMLayer";
import { ThreeGPULayer } from "./ThreeGPULayer";

export interface ThreeGPURenderParameters extends GLRenderParameters {
    scene:Scene;
    camera:Camera;
    target?:RenderTarget;
}

/**
 * ThreeJS DOM layer backed by WebGPURenderer. Falls back to the WebGL2
 * backend on its own when WebGPU is unavailable; pass `forceWebGL: true`
 * to test that path. Materials must be node/TSL materials on both backends.
 */
export class ThreeGPUDOMLayer extends GLDOMLayer {
    renderer:WebGPURenderer;
    /** Resolves once the backend is initialized. Renders before then are skipped. */
    ready:Promise<void>;
    protected layers:ThreeGPULayer[];

    constructor(_dom:HTMLElement, params:WebGPURendererParameters={}) {
        super(_dom);

        this.renderer = new WebGPURenderer(params);
        this.resize();
        this.dom.appendChild(this.renderer.domElement);
        this.ready = this.renderer.init().then(() => {});
    }

    /** True when running on the WebGL2 fallback instead of WebGPU. Only meaningful after `ready`. */
    get isWebGLFallback():boolean {
        return !!(this.renderer.backend as { isWebGLBackend?:boolean }).isWebGLBackend;
    }

    resize(): void {
        super.resize();
        this.renderer.setSize(this.rect.width, this.rect.height);
    }

    externalResize(width: number, height: number): void {
        super.externalResize(width, height);
        this.renderer.setSize(this.rect.width, this.rect.height);
    }

    render(params:ThreeGPURenderParameters) {
        // WebGPURenderer.render() throws until init() has resolved.
        if(!this.renderer.initialized) return;
        this.renderer.setRenderTarget(params.target || null);
        this.renderer.render(params.scene, params.camera);
        this.renderer.setRenderTarget(null);
    }

    dispose(): void {
        super.dispose();
        this.renderer.dispose();
    }
}
