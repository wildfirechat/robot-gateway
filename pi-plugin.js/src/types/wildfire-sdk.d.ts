/**
 * 最小 ambient 声明：仓库内的 JS 版 SDK（client.js / server-sdk）没有类型声明，
 * 这里只声明本插件实际用到的公开接口，避免 `strict` 下 import 变成 any 报错。
 */

declare module "@wildfirechat/server-sdk" {
  export class StreamingTextGeneratingMessageContent {
    text: string;
    streamId: string;
    constructor();
    encode(): any;
  }

  export class StreamingTextGeneratedMessageContent {
    text: string;
    streamId: string;
    constructor();
    encode(): any;
  }

  export class TextMessageContent {
    content: string;
    constructor();
    encode(): any;
  }

  export class ImageMessageContent {
    constructor(fileOrLocalPath?: any, remotePath?: string | null, thumbnail?: string | null);
    encode(): any;
  }

  export class FileMessageContent {
    constructor(
      fileOrLocalPath?: any,
      remotePath?: string | null,
      name?: string,
      size?: number
    );
    encode(): any;
  }

  export const MessageContentMediaType: {
    readonly Image: number;
    readonly Voice: number;
    readonly Video: number;
    readonly File: number;
    readonly [key: string]: number;
  };
}

declare module "@wildfirechat/robot-gateway-client-sdk" {
  export interface IMResultLike {
    code?: number;
    msg?: string;
    result?: any;
    isSuccess?(): boolean;
    getResult?(): any;
    getMsg?(): string;
  }

  export interface MessageHandlerLike {
    onMessage?(message: any): void;
    onConnectionChanged?(connected: boolean): void;
    onError?(error: any): void;
  }

  export interface RobotServiceClientOptions {
    timeout?: number;
    reconnectInterval?: number;
    heartbeatInterval?: number;
    platform?: number;
  }

  export class RobotServiceClient {
    connectionManager?: any;
    constructor(
      gatewayUrl: string,
      messageHandler?: MessageHandlerLike | null,
      options?: RobotServiceClientOptions
    );
    connect(robotId: string, robotSecret: string, timeoutSeconds?: number): Promise<boolean>;
    close(): void;
    isConnected(): boolean;
    isAuthenticated(): boolean;
    getRobotId(): string;
    invoke(method: string, params?: any[]): Promise<IMResultLike>;
    sendMessage(conversation: any, payload: any): Promise<IMResultLike>;
    replyMessage(messageId: string, payload: any, mentionSender?: boolean): Promise<IMResultLike>;
    updateMessage(messageId: string, payload: any): Promise<IMResultLike>;
    getProfile(): Promise<IMResultLike>;
    getUserInfo(userId: string): Promise<IMResultLike>;
    getMessage(messageUid: string): Promise<IMResultLike>;
    uploadFile(
      fileData: Buffer | Uint8Array,
      fileName: string,
      messageContentMediaType?: number,
      mimeType?: string | null
    ): Promise<IMResultLike>;
  }
}
