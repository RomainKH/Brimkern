// Limites de dispatch du moteur, partagées par kernels.ts et selfValidate.ts.
export const WG = 64; // workgroup size for 1D kernels
// Plafond WebGPU d'une dimension de grille (maxComputeWorkgroupsPerDimension par défaut).
export const MAX_WG_DIM = 65535;
