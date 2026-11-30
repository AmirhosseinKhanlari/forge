import type { ForgeScene } from './scene';

/** The live 3D scene, for panels that need to render or paint. */
let current: ForgeScene | null = null;
export const setScene = (s: ForgeScene | null) => (current = s);
export const scene = () => current;
