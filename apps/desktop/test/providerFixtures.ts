import { EventEmitter } from 'node:events';
import type { ModelAuthorizationStatus, ModelPurpose, ModelRoute, SavedModelConnection } from '@computer-use/desktop-api';
import type { ModelKeyStore } from '../src/main/modelAccess.js';
import type { ModelCredential } from '../src/main/modelBootstrap.js';
import { connectionId } from '../src/main/modelKeyStore.js';

export class KeychainStore implements ModelKeyStore {
  available = true;
  readonly rows: SavedModelConnection[] = [];
  readonly values = new Map<string, string>();
  readonly calls: string[] = [];
  failSave = false;

  async list(): Promise<SavedModelConnection[]> {
    this.calls.push('list');
    return structuredClone(this.rows);
  }

  async save(route: ModelRoute, apiKey: string): Promise<SavedModelConnection> {
    this.calls.push('save');
    if (this.failSave) throw new Error('keychain write failed');
    const saved = { id: connectionId(route), route: structuredClone(route) };
    this.values.set(saved.id, apiKey);
    const previous = this.rows.findIndex((row) => row.id === saved.id);
    if (previous >= 0) this.rows.splice(previous, 1);
    this.rows.push(saved);
    return structuredClone(saved);
  }

  async load(id: string): Promise<{ route: ModelRoute; api_key: string } | null> {
    this.calls.push('load');
    const row = this.rows.find((item) => item.id === id);
    const value = this.values.get(id);
    return row && value ? { route: structuredClone(row.route), api_key: value } : null;
  }

  async forget(id: string): Promise<void> {
    this.calls.push('forget');
    this.values.delete(id);
    const index = this.rows.findIndex((row) => row.id === id);
    if (index >= 0) this.rows.splice(index, 1);
  }
}

export class ModelStub extends EventEmitter {
  authorization: ModelAuthorizationStatus = {
    phase: 'not_configured', route: null, credential_kind: null, storage: null,
    authorized_purposes: [], can_authorize: true, can_save: true, planning_available: false,
    saved: [], reason: null,
  };
  providerConnectionId: string | null = null;
  readonly activations: Array<{ route: ModelRoute; credential: ModelCredential; purposes: ModelPurpose[] }> = [];
  revoked = 0;

  async activateProvider(
    route: ModelRoute,
    credential: ModelCredential,
    purposes: ModelPurpose[],
    storage: 'memory' | 'keychain',
    providerConnectionId: string,
  ): Promise<void> {
    this.activations.push({ route: structuredClone(route), credential: structuredClone(credential), purposes: [...purposes] });
    this.providerConnectionId = providerConnectionId;
    this.authorization = {
      ...this.authorization,
      phase: 'authorized', route: structuredClone(route), credential_kind: credential.kind,
      storage, authorized_purposes: [...purposes],
    };
    this.emit('status', this.authorization);
  }

  async revoke(): Promise<void> {
    this.revoked += 1;
    this.providerConnectionId = null;
    this.authorization = {
      ...this.authorization,
      phase: 'not_configured', route: null, credential_kind: null, storage: null, authorized_purposes: [],
    };
    this.emit('status', this.authorization);
  }
}
