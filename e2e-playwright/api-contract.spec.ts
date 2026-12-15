import { readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, test } from '@playwright/test';

import { FIXTURE_RECIPE_NAME, getMealieEnv, REPO_ROOT } from '../e2e-shared/config';

/**
 * Mealie API contract checks: plain HTTP against the Dockerized Mealie the E2E job already
 * runs (no browser, no extension). Each test hits one endpoint `utils/network.ts` calls and
 * asserts the status plus the fields the extension actually reads, so a Mealie API change
 * goes red here instead of only in mocked unit tests.
 *
 * Not covered: `/api/households/mealplans/today` (meal plan feature is being removed).
 *
 * The recipe created here gets its own name and source URL so the browser import spec's
 * name/orgURL match (`waitForRecipe`) can never be satisfied by it.
 */

const mealie = getMealieEnv();

const CONTRACT_RECIPE_NAME = 'Pistachio-Crusted Salmon (API Contract)';
const CONTRACT_SOURCE_URL = 'http://localhost:8730/api-contract-recipe.html';
/** Never fetched successfully: nothing listens on this port inside the Mealie container. */
const UNREACHABLE_URL = 'http://localhost:1/not-a-recipe.html';
const REQUEST_TIMEOUT_MS = 30_000;

async function api(
    route: string,
    init: { method?: string; body?: unknown } = {},
): Promise<{ status: number; body: unknown }> {
    const { server, token } = mealie!;
    const res = await fetch(`${server.replace(/\/+$/, '')}${route}`, {
        method: init.method ?? 'GET',
        headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    let body: unknown = text;
    try {
        body = text ? JSON.parse(text) : undefined;
    } catch {
        // keep raw text for the failure message
    }
    return { status: res.status, body };
}

type Item = Record<string, unknown>;

function itemsOf(body: unknown): Item[] {
    expect(body, 'paginated response').toEqual(
        expect.objectContaining({ items: expect.any(Array) }),
    );
    return (body as { items: Item[] }).items;
}

test.describe.serial('Mealie API contract (endpoints used by utils/network.ts)', () => {
    let recipeSlug = '';
    let recipeId = '';

    test.beforeEach(({}, testInfo) => {
        testInfo.skip(
            !mealie,
            'Set E2E_MEALIE_SERVER + E2E_MEALIE_TOKEN (or run `pnpm test:e2e:up`).',
        );
    });

    test('GET /api/users/self returns username + groupSlug (getUser)', async () => {
        const { status, body } = await api('/api/users/self');
        expect(status, JSON.stringify(body)).toBe(200);
        expect(body).toEqual(
            expect.objectContaining({
                username: expect.any(String),
                groupSlug: expect.any(String),
            }),
        );
    });

    test('POST /api/recipes/create/html-or-json returns the new slug (createRecipeFromHTML)', async () => {
        const fixture = readFileSync(
            path.join(REPO_ROOT, 'e2e-shared/fixtures/recipe.html'),
            'utf8',
        );
        const html = fixture.split(FIXTURE_RECIPE_NAME).join(CONTRACT_RECIPE_NAME);

        const { status, body } = await api('/api/recipes/create/html-or-json', {
            method: 'POST',
            body: {
                data: html,
                url: CONTRACT_SOURCE_URL,
                includeTags: true,
                includeCategories: true,
            },
        });
        expect(status, JSON.stringify(body)).toBe(201);
        expect(typeof body, 'response body is the bare slug string').toBe('string');
        recipeSlug = body as string;
        expect(recipeSlug).not.toBe('');
    });

    test('GET /api/recipes lists and searches recipes with id/name/slug/orgURL (findRecipeByURL, searchRecipesByName)', async () => {
        const recent = await api(
            '/api/recipes?perPage=100&orderBy=dateUpdated&orderDirection=desc',
        );
        expect(recent.status, JSON.stringify(recent.body)).toBe(200);
        const hit = itemsOf(recent.body).find((r) => r.slug === recipeSlug);
        expect(hit, `recipe ${recipeSlug} in recent list`).toBeDefined();
        expect(hit).toEqual(
            expect.objectContaining({
                id: expect.any(String),
                name: CONTRACT_RECIPE_NAME,
                slug: recipeSlug,
            }),
        );
        // Duplicate detection compares orgURL client-side: the key must still be serialized.
        expect(hit).toHaveProperty('orgURL');
        recipeId = hit!.id as string;

        const search = await api(
            `/api/recipes?search=${encodeURIComponent('Pistachio')}&perPage=5`,
        );
        expect(search.status, JSON.stringify(search.body)).toBe(200);
        expect(itemsOf(search.body).map((r) => r.slug)).toContain(recipeSlug);
    });

    test('shopping lists: list id/name and add a recipe by id (getShoppingLists, addRecipeToShoppingList)', async () => {
        // Test setup (not an extension call): a fresh Mealie has no shopping list.
        const created = await api('/api/households/shopping/lists', {
            method: 'POST',
            body: { name: 'API Contract List' },
        });
        expect(created.status, JSON.stringify(created.body)).toBe(201);

        const lists = await api('/api/households/shopping/lists?perPage=50');
        expect(lists.status, JSON.stringify(lists.body)).toBe(200);
        const list = itemsOf(lists.body).find((l) => l.name === 'API Contract List');
        expect(list).toEqual(expect.objectContaining({ id: expect.any(String) }));
        const listId = list!.id as string;

        const added = await api(
            `/api/households/shopping/lists/${encodeURIComponent(listId)}/recipe`,
            {
                method: 'POST',
                body: [{ recipeId }],
            },
        );
        expect(added.status, JSON.stringify(added.body)).toBeGreaterThanOrEqual(200);
        expect(added.status, JSON.stringify(added.body)).toBeLessThan(300);

        const detail = await api(`/api/households/shopping/lists/${encodeURIComponent(listId)}`);
        expect(detail.status, JSON.stringify(detail.body)).toBe(200);
        const listItems = (detail.body as { listItems?: unknown[] }).listItems ?? [];
        expect(listItems.length, 'ingredients were added to the list').toBeGreaterThan(0);
    });

    // Mealie fetches these URLs itself, and its scraper refuses/can't reach anything hermetic
    // from inside the container. So these only prove the route exists and still accepts the
    // request body the extension sends: a removed route (404/405) or renamed field (422) fails.
    for (const [route, body, caller] of [
        ['/api/recipes/test-scrape-url', { url: UNREACHABLE_URL }, 'testScrapeUrlDetailed'],
        [
            '/api/recipes/create/url',
            { url: UNREACHABLE_URL, includeTags: false, includeCategories: false },
            'createRecipeFromURL',
        ],
    ] as const) {
        test(`POST ${route} accepts the extension's request shape (${caller})`, async () => {
            const res = await api(route, { method: 'POST', body });
            console.log(`[api-contract] POST ${route} with unreachable URL -> ${res.status}`);
            expect([404, 405, 422], JSON.stringify(res.body)).not.toContain(res.status);
        });
    }
});
