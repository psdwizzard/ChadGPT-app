import type { BrainId } from '../../core/contract';

// SHA-256 of the executables, not the transport. Codex: verified against the .zst
// digests on rust-v0.180.0; Claude: manifest.json from the native installer.
const targets = {
  'darwin-arm64': {
    codex: 'aarch64-apple-darwin',
    chatgpt: '80203a1d83c9e8ec14ae4089f33adc3cd0d9df1007498cb129f14b2fe811316c',
    host: '00038cc642d3e9ffe1d0418f984aa3c2947639db734116958d767293149fecad',
    claude: '85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161',
  },
  'darwin-x64': {
    codex: 'x86_64-apple-darwin',
    chatgpt: '7ce6b3eb5897d4606b5640a6ebafd35ff8dc991108843feff05ce29abb081eaa',
    host: 'bb3f80ed65793296411add88f6a63786db9e0f8032cf254c5351b68b69edbeac',
    claude: 'd34e1cb82015b050471a97574aa6ea6f698ecf3a97a61c980961f43ad9f838f5',
  },
  'win32-x64': {
    codex: 'x86_64-pc-windows-msvc.exe',
    chatgpt: '1ced3037c27ab68bd7e53e7ef5801293fea743ec7474b6318d2788c8d0bbf9a2',
    host: '117cfe4509a3f0510c40962d47e8032203caf97e3406a9d516306e92118e8936',
    claude: '966f4b2ce962298f5dee6a942e8c47c8f97392e69e728e622319a98b259c0680',
  },
};

export type Download = { file: string; sha256: string; url: string };

/** The first file is the CLI itself; any others must sit beside it. */
export function release(id: BrainId, platform = `${process.platform}-${process.arch}`): { version: string; files: Download[] } | undefined {
  const target = targets[platform as keyof typeof targets];
  if (!target) return;
  const ext = platform.startsWith('win32') ? '.exe' : '';
  if (id === 'claude') {
    const version = '2.1.311';
    return { version, files: [{ file: `claude-${version}${ext}`, sha256: target.claude,
      url: `https://downloads.claude.ai/claude-code-releases/${version}/${platform}/claude${ext}.zst` }] };
  }
  const version = '0.180.0';
  const base = `https://github.com/openai/codex/releases/download/rust-v${version}`;
  return { version, files: [
    { file: `codex-${version}${ext}`, sha256: target.chatgpt, url: `${base}/codex-${target.codex}.zst` },
    // Newer models (GPT-6.3 Astra) make every tool call through this. Codex finds it by this exact name.
    { file: `codex-code-mode-host${ext}`, sha256: target.host, url: `${base}/codex-code-mode-host-${target.codex}.zst` },
  ] };
}
