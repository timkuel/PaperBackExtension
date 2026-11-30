const { test } = require('node:test')
const assert = require('node:assert/strict')
const { createCipheriv } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

test('built MangaHub source does not include Cheerio runtime code', () => {
    const bundlePath = path.join(__dirname, '..', 'bundles', '0.8', 'Mangahub', 'source.js')
    const bundle = fs.readFileSync(bundlePath, 'utf8')
    assert.doesNotMatch(bundle, /node_modules\/cheerio\//)
    assert.doesNotMatch(bundle, /api\.mghcdn\.com\/graphql/)
})

const payload = JSON.stringify({ p: 'series/chapter/', i: ['1.jpg', '2.jpg'] })
const encryptPages = (keyId, keyBytes, iv) => {
    const cipher = createCipheriv('aes-256-gcm', keyBytes, iv)
    const ciphertext = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()])
    return `enc:v1:${keyId}:${iv.toString('base64url')}:${cipher.getAuthTag().toString('base64url')}:${ciphertext.toString('base64url')}`
}

test('built Paperback 0.8 source fetches a chapter key and decrypts pages', async () => {
    let graphqlRequests = 0
    let keyRequests = 0
    let keyId = 'fixture-key'
    let keyBytes = Buffer.from(Array.from({ length: 32 }, (_, index) => index))
    let encryptedPages = encryptPages(keyId, keyBytes, Buffer.from(Array.from({ length: 12 }, (_, index) => index + 32)))
    global.App = {
        createRequest: request => request,
        createChapterDetails: details => details,
        createSourceStateManager: () => ({ retrieve: async key => key === 'slug_series' ? 'series' : key === 'mhub_key' ? 'fixture-token' : '', store: async () => {} }),
        createRequestManager: () => ({
            getDefaultUserAgent: async () => 'Paperback test',
            cookieStore: { getAllCookies: () => [] },
            schedule: async request => {
                if (request.method === 'HEAD') return { status: 404, headers: {}, data: '' }
                if (request.url.endsWith('/graphql')) {
                    assert.equal(request.url, 'https://mangahub.io/graphql')
                    assert.equal(request.headers.Cookie, 'mhub_access=fixture-token;')
                    graphqlRequests++
                    return { status: 200, data: JSON.stringify({ data: { chapter: { pages: encryptedPages } } }) }
                }
                if (request.url.endsWith('/api/chapter-crypto')) {
                    keyRequests++
                    const keyData = keyId === 'rotated-key'
                        ? { keys: { [keyId]: keyBytes.toString('base64url') } }
                        : { keyId, key: keyBytes.toString('base64url') }
                    return { status: 200, data: JSON.stringify({ ...keyData, expiresAt: Date.now() + 300000 }) }
                }
                throw new Error(`Unexpected request: ${request.url}`)
            }
        })
    }

    const bundlePath = path.join(__dirname, '..', 'bundles', '0.8', 'Mangahub', 'source.js')
    const { Sources } = require(bundlePath)
    const source = new Sources.Mangahub()
    const first = await source.getChapterDetails('series', '1')
    const second = await source.getChapterDetails('series', '2')
    assert.deepEqual(first.pages, [
        'https://imgx.mghcdn.com/series/chapter/1.jpg',
        'https://imgx.mghcdn.com/series/chapter/2.jpg'
    ])
    assert.deepEqual(second.pages, first.pages)
    assert.equal(graphqlRequests, 2)
    assert.equal(keyRequests, 1)

    keyId = 'rotated-key'
    keyBytes = Buffer.from(Array.from({ length: 32 }, (_, index) => index + 1))
    encryptedPages = encryptPages(keyId, keyBytes, Buffer.from(Array.from({ length: 12 }, (_, index) => index + 33)))
    const afterRotation = await source.getChapterDetails('series', '3')
    assert.deepEqual(afterRotation.pages, first.pages)
    assert.equal(keyRequests, 2)
    delete global.App
})

test('built source uses CDN pages first and caches the result without fetching a chapter key', async () => {
    let headRequests = 0
    let graphqlRequests = 0
    let keyRequests = 0
    global.App = {
        createRequest: request => request,
        createChapterDetails: details => details,
        createSourceStateManager: () => ({ retrieve: async key => key === 'slug_series' ? 'series' : '', store: async () => {} }),
        createRequestManager: () => ({
            getDefaultUserAgent: async () => 'Paperback test',
            cookieStore: { getAllCookies: () => [] },
            schedule: async request => {
                if (request.method === 'HEAD') {
                    headRequests++
                    const exists = /^https:\/\/imgx\.mghcdn\.com\/series\/1\/[12]\.jpg$/.test(request.url)
                    return { status: exists ? 200 : 404, headers: exists ? { 'Content-Type': 'image/jpeg' } : {}, data: '' }
                }
                if (request.url.endsWith('/graphql')) graphqlRequests++
                if (request.url.endsWith('/api/chapter-crypto')) keyRequests++
                throw new Error(`Unexpected request: ${request.url}`)
            }
        })
    }

    const bundlePath = path.join(__dirname, '..', 'bundles', '0.8', 'Mangahub', 'source.js')
    const { Sources } = require(bundlePath)
    const source = new Sources.Mangahub()
    const first = await source.getChapterDetails('series', '1')
    const probesAfterFirst = headRequests
    const cached = await source.getChapterDetails('series', '1')
    assert.deepEqual(first.pages, [
        'https://imgx.mghcdn.com/series/1/1.jpg',
        'https://imgx.mghcdn.com/series/1/2.jpg'
    ])
    assert.deepEqual(cached.pages, first.pages)
    assert.equal(headRequests, probesAfterFirst)
    assert.equal(graphqlRequests, 0)
    assert.equal(keyRequests, 0)
    delete global.App
})

test('chapter list mainSlug is used for CDN URLs when it differs from manga ID', async () => {
    const state = new Map()
    let graphqlRequests = 0
    global.App = {
        createRequest: request => request,
        createChapter: chapter => chapter,
        createChapterDetails: details => details,
        createSourceStateManager: () => ({ retrieve: async key => state.get(key) ?? '', store: async (key, value) => state.set(key, value) }),
        createRequestManager: () => ({
            getDefaultUserAgent: async () => 'Paperback test',
            cookieStore: { getAllCookies: () => [] },
            schedule: async request => {
                if (request.method === 'HEAD') {
                    const exists = request.url === 'https://imgx.mghcdn.com/canonical-slug/4/1.png'
                    return { status: exists ? 200 : 404, headers: exists ? { 'content-type': 'image/png' } : {}, data: '' }
                }
                if (request.url.endsWith('/graphql')) {
                    assert.equal(request.url, 'https://mangahub.io/graphql')
                    graphqlRequests++
                    return { status: 200, data: JSON.stringify({ data: { manga: {
                        mainSlug: 'canonical-slug', chapters: [{ number: 4, title: 'Chapter 4', date: '2024-01-01' }]
                    } } }) }
                }
                throw new Error(`Unexpected request: ${request.url}`)
            }
        })
    }

    const bundlePath = path.join(__dirname, '..', 'bundles', '0.8', 'Mangahub', 'source.js')
    const { Sources } = require(bundlePath)
    const source = new Sources.Mangahub()
    const chapters = await source.getChapters('library-slug')
    const details = await source.getChapterDetails('library-slug', '4')
    assert.equal(chapters.length, 1)
    assert.deepEqual(details.pages, ['https://imgx.mghcdn.com/canonical-slug/4/1.png'])
    assert.equal(state.get('slug_library-slug'), 'canonical-slug')
    assert.equal(graphqlRequests, 1)
    delete global.App
})

test('Discover uses the current same-origin GraphQL endpoint and reports Cloudflare blocks', async () => {
    let apiStatus = 200
    global.App = {
        createRequest: request => request,
        createHomeSection: section => section,
        createPartialSourceManga: manga => manga,
        createSourceStateManager: () => ({ retrieve: async () => '', store: async () => {} }),
        createRequestManager: () => ({
            getDefaultUserAgent: async () => 'Paperback test',
            cookieStore: { getAllCookies: () => [] },
            schedule: async request => {
                if (request.url.endsWith('/graphql')) {
                    assert.equal(request.url, 'https://mangahub.io/graphql')
                    return apiStatus === 200
                        ? { status: 200, data: JSON.stringify({ data: {
                            latest_popular: [], latest: [], popular: { rows: [{ id: '1', title: 'A Series', slug: 'a-series', image: 'cover.jpg' }] },
                            new: { rows: [] }, completed: { rows: [] }
                        } }), headers: {} }
                        : { status: 403, data: '<title>Just a moment...</title>', headers: {} }
                }
                throw new Error(`Unexpected request: ${request.url}`)
            }
        })
    }

    const bundlePath = path.join(__dirname, '..', 'bundles', '0.8', 'Mangahub', 'source.js')
    const { Sources } = require(bundlePath)
    const source = new Sources.Mangahub()
    const sections = []
    await source.getHomePageSections(section => sections.push(section))
    assert.equal(sections.length, 5)
    assert.equal(sections[0].items[0].mangaId, 'a-series')

    apiStatus = 403
    await assert.rejects(source.getHomePageSections(() => {}), /Cloudflare bypass/)
    delete global.App
})

test('access-key refresh replaces only the MangaHub token and preserves Cloudflare clearance', async () => {
    const cookies = [{ name: 'mhub_access', value: 'old' }, { name: 'cf_clearance', value: 'keep' }]
    const state = new Map([['mhub_key', 'old']])
    global.App = {
        createRequest: request => request,
        createCookie: cookie => cookie,
        createSourceStateManager: () => ({ retrieve: async key => state.get(key), store: async (key, value) => state.set(key, value) }),
        createRequestManager: () => ({
            getDefaultUserAgent: async () => 'Paperback test',
            cookieStore: {
                getAllCookies: () => cookies,
                removeCookie: cookie => cookies.splice(cookies.indexOf(cookie), 1),
                addCookie: cookie => cookies.push(cookie)
            },
            schedule: async request => {
                assert.equal(request.url, 'https://mangahub.io/chapter/the-last-human/chapter-1?reloadKey=1')
                assert.equal(request.headers.Cookie, 'mhub_access=old;')
                return { status: 200, data: '', headers: { 'Set-Cookie': 'mhub_access=new; Path=/' } }
            }
        })
    }

    const bundlePath = path.join(__dirname, '..', 'bundles', '0.8', 'Mangahub', 'source.js')
    const { Sources } = require(bundlePath)
    const source = new Sources.Mangahub()
    await source.refreshAPIKey()
    assert.equal(await source.getMhubAccess(), 'new')
    assert.equal(state.get('mhub_key'), 'new')
    assert.ok(cookies.some(cookie => cookie.name === 'cf_clearance' && cookie.value === 'keep'))
    assert.equal(cookies.filter(cookie => cookie.name === 'mhub_access').length, 1)
    delete global.App
})

test('chapter GraphQL retries once with a refreshed access key', async () => {
    const cookies = [{ name: 'mhub_access', value: 'old' }, { name: 'cf_clearance', value: 'keep' }]
    const state = new Map([['mhub_key', 'old'], ['slug_series', 'series']])
    let graphqlRequests = 0
    let refreshRequests = 0
    global.App = {
        createRequest: request => request,
        createCookie: cookie => cookie,
        createChapterDetails: details => details,
        createSourceStateManager: () => ({ retrieve: async key => state.get(key) ?? '', store: async (key, value) => state.set(key, value) }),
        createRequestManager: () => ({
            getDefaultUserAgent: async () => 'Paperback test',
            cookieStore: {
                getAllCookies: () => cookies,
                removeCookie: cookie => cookies.splice(cookies.indexOf(cookie), 1),
                addCookie: cookie => cookies.push(cookie)
            },
            schedule: async request => {
                if (request.method === 'HEAD') return { status: 404, headers: {}, data: '' }
                if (request.url.endsWith('/graphql')) {
                    graphqlRequests++
                    assert.equal(request.headers.Cookie, `mhub_access=${graphqlRequests === 1 ? 'old' : 'new'};`)
                    return graphqlRequests === 1
                        ? { status: 200, data: JSON.stringify({ errors: [{ message: 'API key expired' }] }), headers: {} }
                        : { status: 200, data: JSON.stringify({ data: { chapter: { pages: JSON.stringify({ p: 'series/1/', i: ['1.jpg'] }) } } }), headers: {} }
                }
                if (request.url.includes('reloadKey=1')) {
                    refreshRequests++
                    return { status: 200, data: '', headers: { 'Set-Cookie': 'mhub_access=new; Path=/' } }
                }
                throw new Error(`Unexpected request: ${request.url}`)
            }
        })
    }

    const bundlePath = path.join(__dirname, '..', 'bundles', '0.8', 'Mangahub', 'source.js')
    const { Sources } = require(bundlePath)
    const source = new Sources.Mangahub()
    const details = await source.getChapterDetails('series', '1')
    assert.deepEqual(details.pages, ['https://imgx.mghcdn.com/series/1/1.jpg'])
    assert.equal(graphqlRequests, 2)
    assert.equal(refreshRequests, 1)
    assert.ok(cookies.some(cookie => cookie.name === 'cf_clearance' && cookie.value === 'keep'))
    delete global.App
})
