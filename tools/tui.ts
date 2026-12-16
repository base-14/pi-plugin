import { DynamicBorder, type ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Container, SelectList, Text, type SelectItem } from '@earendil-works/pi-tui';
import {
  KNOWN_REGIONS,
  buildScoutEndpoint,
  isValidOrgSlug,
  isValidRegionCode,
  normalizeEndpoint,
  type ParsedEndpoint,
} from '../site.js';

const CUSTOM_REGION = '__custom_region__';

const selectFromList = async (
  ctx: ExtensionContext,
  title: string,
  items: SelectItem[],
): Promise<string | undefined> => {
  const choice = await ctx.ui.custom<string | null>((tui, theme, _keybindings, done) => {
    const container = new Container();
    container.addChild(new DynamicBorder((s: string) => theme.fg('accent', s)));
    container.addChild(new Text(theme.fg('accent', theme.bold(title)), 1, 0));

    const selectList = new SelectList(items, Math.min(items.length, 10), {
      selectedPrefix: (text) => theme.fg('accent', text),
      selectedText: (text) => theme.fg('accent', text),
      description: (text) => theme.fg('muted', text),
      scrollInfo: (text) => theme.fg('dim', text),
      noMatch: (text) => theme.fg('warning', text),
    });
    selectList.onSelect = (item) => {
      done(item.value);
    };
    selectList.onCancel = () => {
      done(null);
    };
    container.addChild(selectList);
    container.addChild(new Text(theme.fg('dim', '↑↓ navigate • enter select • esc cancel'), 1, 0));
    container.addChild(new DynamicBorder((s: string) => theme.fg('accent', s)));

    return {
      render(width: number) {
        return container.render(width);
      },
      invalidate() {
        container.invalidate();
      },
      handleInput(data: string) {
        selectList.handleInput(data);
        tui.requestRender();
      },
    };
  });
  return choice ?? undefined;
};

export const pickScoutEndpoint = async (ctx: ExtensionContext): Promise<ParsedEndpoint | undefined> => {
  if (ctx.mode !== 'tui') return undefined;

  const mode = await selectFromList(ctx, 'Connect to base14 Scout', [
    {
      value: 'cloud',
      label: 'base14 Scout Cloud (organization + region)',
      description: 'https://<org>.api.<region>-scout.base14.io/mcp/v1',
    },
    {
      value: 'custom',
      label: 'Custom Scout MCP URL',
      description: 'BYOC, self-hosted, or local scout-api (e.g. http://localhost:8080/mcp/v1)',
    },
  ]);

  if (!mode) return undefined;

  if (mode === 'cloud') {
    const orgInput = await ctx.ui.input('Organization slug (e.g. acme)', '');
    if (orgInput === undefined) return undefined;
    const org = orgInput.trim().toLowerCase();
    if (!isValidOrgSlug(org)) {
      ctx.ui.notify('Invalid organization slug. Use lowercase letters, digits, and hyphens.', 'error');
      return undefined;
    }

    const regionItems: SelectItem[] = [
      ...KNOWN_REGIONS.map((region) => ({
        value: region.code,
        label: region.label,
        description: `${org}.api.${region.code}-scout.base14.io`,
      })),
      {
        value: CUSTOM_REGION,
        label: 'Other region code',
        description: `Enter a region code for ${org}.api.<region>-scout.base14.io`,
      },
    ];
    let region = await selectFromList(ctx, `Select Scout region for ${org}`, regionItems);
    if (!region) return undefined;

    if (region === CUSTOM_REGION) {
      const regionInput = await ctx.ui.input('Region code (e.g. use1, euw1, aps1, as1)', '');
      if (regionInput === undefined) return undefined;
      region = regionInput.trim().toLowerCase();
      if (!isValidRegionCode(region)) {
        ctx.ui.notify('Invalid region code. Use lowercase letters, digits, and hyphens.', 'error');
        return undefined;
      }
    }

    return normalizeEndpoint(buildScoutEndpoint(org, region));
  }

  const customInput = await ctx.ui.input('Scout MCP URL or domain', 'https://<org>.api.use1-scout.base14.io/mcp/v1');
  if (customInput === undefined) return undefined;
  const parsed = normalizeEndpoint(customInput);
  if (!parsed) {
    ctx.ui.notify(
      'Invalid Scout MCP URL. Use https://<host>/mcp/v1 (http:// is allowed only for localhost).',
      'error',
    );
    return undefined;
  }
  return parsed;
};
