import { OrthographicCamera, PerspectiveCamera, Scene } from "three/webgpu";
import { GLLayer } from "../gl/GLLayer";
import { ThreeGPUDOMLayer, ThreeGPURenderParameters } from "./ThreeGPUDOMLayer";

export abstract class ThreeGPULayer extends GLLayer {
    gl:ThreeGPUDOMLayer;
    camera:PerspectiveCamera|OrthographicCamera;
    scene:Scene;
    protected params:ThreeGPURenderParameters;

    constructor(_gl:ThreeGPUDOMLayer) {
        super(_gl);
        this.scene = new Scene();
        this.params = {
            scene: this.scene,
            camera: null,
            target: null
        }
    }

    setSize(width: number, height: number): void {
        if(this.camera.type === "PerspectiveCamera") {
            const cam = this.camera as PerspectiveCamera;
            cam.aspect = width/height;
        } else {
            const cam = this.camera as OrthographicCamera;
            cam.left = -width/2;
            cam.right =  width/2;
            cam.top = height/2;
            cam.bottom = -height/2;
        }

        this.camera.updateProjectionMatrix();
    }

    render() {
        if(!this.active) return;
        this.gl.render(this.params);
    }
}
