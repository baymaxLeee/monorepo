export interface DevelopmentElectronBundleOptions {
  electronExecutable: string;
  productName: string;
  bundleIdentifier: string;
  cacheDirectory: string;
}

export declare const createDevelopmentElectronBundle: (options: DevelopmentElectronBundleOptions) => Promise<string>;
