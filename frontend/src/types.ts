export interface AuthUser {
  id: string;
  provider: string;
  providerId: string;
  username: string;
  displayName: string;
  avatar?: string;
  email?: string;
  isOwner?: boolean;
  profileId: string;
}

export interface AuthProvider {
  name: string;
  displayName: string;
  color?: string;
}

export interface ChatAttachment {
  name: string;
  type: string;
  data: string; // data URL (base64) for images, or UTF-8 text / data URL for files
}

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  author?: string;
  source?: 'local' | 'web' | 'discord' | 'cli' | 'dm';
  timestamp?: number;
  discordId?: string;
}

export interface WebPrompt {
  id: string;
  question: string;
  options: string[];
  defaultOption?: string;
  timeoutSeconds: number;
}

export interface SSEPayload {
  token?: string;
  status?: string;
  keepalive?: boolean;
  prompt?: WebPrompt;
  promptResolved?: {
    id: string;
    answer?: string;
    timedOut?: boolean;
    defaultOption?: string;
  };
  done?: boolean;
  replyContent?: string;
  error?: string;
}
