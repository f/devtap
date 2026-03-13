declare module 'chrome-remote-interface' {
  interface CDPClient {
    Network: {
      enable(params?: any): Promise<void>;
      getResponseBody(params: { requestId: string }): Promise<{ body: string; base64Encoded: boolean }>;
      on(event: string, callback: (params: any) => void): void;
    };
    Runtime: {
      enable(): Promise<void>;
      evaluate(params: { expression: string }): Promise<any>;
      callFunctionOn(params: { objectId: string; functionDeclaration: string; returnByValue?: boolean }): Promise<{ result: any; exceptionDetails?: any }>;
      on(event: string, callback: (params: any) => void): void;
    };
    Page: {
      enable(): Promise<void>;
      on(event: string, callback: (params: any) => void): void;
    };
    Log: {
      enable(): Promise<void>;
      on(event: string, callback: (params: any) => void): void;
    };
    Console: {
      enable(): Promise<void>;
      on(event: string, callback: (params: any) => void): void;
    };
    close(): Promise<void>;
    on(event: string, callback: (...args: any[]) => void): void;
  }

  function CDP(options?: { host?: string; port?: number; target?: string }): Promise<CDPClient>;

  export default CDP;
  export { CDPClient as Client };
}
