import type { SyncTarget } from '../../core/types';

type Repository = SyncTarget & { url: string };

export const emptyRepository: Repository = { url: '', branch: 'main', folder: '', pullRequest: false };

export function syncTarget({ branch, folder, pullRequest }: Repository): SyncTarget {
  return { branch: branch.trim() || 'main', folder: folder.trim(), pullRequest };
}

export function RepositoryFields({ value, onChange, download }: {
  value: Repository;
  onChange: (next: Repository) => void;
  download?: boolean;
}) {
  return (
    <div className="repository-fields">
      <label className="label" htmlFor="purl">GitHub repository address</label>
      <input
        id="purl"
        className="field"
        autoFocus={download}
        placeholder="https://github.com/studio/game-writing.git"
        value={value.url}
        onChange={(e) => onChange({ ...value, url: e.target.value })}
      />
      <p className="hint">Use the repository URL, without /tree/ or a folder path.</p>
      <div className="row2">
        <label>
          <span className="label">Branch</span>
          <input className="field" placeholder="main" value={value.branch} onChange={(e) => onChange({ ...value, branch: e.target.value })} />
        </label>
        <label>
          <span className="label">Project folder</span>
          <input className="field" placeholder="e.g. Writing/Story" value={value.folder} onChange={(e) => onChange({ ...value, folder: e.target.value })} />
        </label>
      </div>
      <p className="hint">Enter the path from the repository root, or leave blank for the root.</p>
      <label className="pr-option">
        <input type="checkbox" checked={value.pullRequest} onChange={(e) => onChange({ ...value, pullRequest: e.target.checked })} />
        Use a pull request
      </label>
      <p className="hint">Recommended for protected branches. Your team reviews changes on GitHub before merging.</p>
    </div>
  );
}
