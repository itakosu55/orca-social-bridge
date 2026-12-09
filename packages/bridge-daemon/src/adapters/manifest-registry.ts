import type { SqliteHistoryStore } from '@orca-social-bridge/core';
import type { SourceManifest, SourceType } from '@orca-social-bridge/domain';
import type { SourceAdapterPort } from '@orca-social-bridge/application';
import type { UnifiedSqliteCommunicationRepository } from '@orca-social-bridge/infra-sqlite';

export interface ObservedEntitiesPayload {
  spaces: Array<{ source: string; id: string; name: string | null }>;
  channels: Array<{ source: string; spaceId: string | null; id: string; name: string | null }>;
  roles: Array<{ source: string; guildId: string; id: string; name: string }>;
  cleCourses: Array<{
    courseId: string;
    courseCode: string | null;
    title: string;
    termId: string | null;
    termName: string | null;
  }>;
  tags: string[];
}

/**
 * Registry of all v2 SourceAdapters & their self-describing SourceManifests,
 * plus observed entity discovery for dynamic routing rule-builder dropdowns.
 */
export class SourceManifestRegistry {
  private readonly adapters = new Map<SourceType, SourceAdapterPort>();

  constructor(
    private readonly deps: {
      store: SqliteHistoryStore;
      commRepo?: UnifiedSqliteCommunicationRepository;
    },
  ) {}

  register(adapter: SourceAdapterPort): void {
    this.adapters.set(adapter.manifest.source, adapter);
    this.deps.commRepo?.registerManifest(adapter.manifest);
  }

  getAdapter(source: SourceType): SourceAdapterPort | undefined {
    return this.adapters.get(source);
  }

  listAdapters(): SourceAdapterPort[] {
    return [...this.adapters.values()];
  }

  listManifests(): SourceManifest[] {
    return [...this.adapters.values()].map((a) => structuredClone(a.manifest));
  }

  getObservedEntities(): ObservedEntitiesPayload {
    const spaces: ObservedEntitiesPayload['spaces'] = [];
    const seenSpaces = new Set<string>();
    const roles: ObservedEntitiesPayload['roles'] = [];

    for (const sp of this.deps.store.listSpaces({})) {
      const key = `${sp.platform}:${sp.spaceId}`;
      if (!seenSpaces.has(key)) {
        seenSpaces.add(key);
        spaces.push({ source: sp.platform, id: sp.spaceId, name: sp.name });
      }
      if (sp.platform === 'discord') {
        for (const r of this.deps.store.listSpaceRoles('discord', sp.spaceId)) {
          roles.push({
            source: 'discord',
            guildId: sp.spaceId,
            id: r.roleId,
            name: r.name,
          });
        }
      }
    }

    const convs = this.deps.store.listConversations({ limit: 300 });
    const channels = convs.map((c) => ({
      source: c.platform,
      spaceId: c.guild?.id ?? null,
      id: c.channel.id,
      name: c.channel.name,
    }));

    const cleCourses = this.deps.store
      .listCleCourses({ includeUnavailable: true })
      .map((c) => ({
        courseId: c.courseId,
        courseCode: c.courseCode,
        title: c.courseName,
        termId: c.termId,
        termName: c.termName,
      }));

    const tags = this.deps.commRepo?.listObservedTags() ?? [];

    return {
      spaces,
      channels,
      roles,
      cleCourses,
      tags,
    };
  }
}
