const http = require('http')
const {
  extractUrls,
  normalizeUrl,
  extractProductId,
  collectGroundedUrls,
  isBareHomepage,
  probeUrl,
  verifyDraftUrls,
  scrubBrokenUrls,
  verifyPriceMatchesLinks,
  isMissingProductLinks
} = require('../util/chat/urlVerifier')

describe('urlVerifier — comprehensive suite', () => {
  describe('extractUrls', () => {
    test('strips trailing punctuation, bold markers, angle brackets, and preserves balanced Wikipedia parens', () => {
      const text = [
        'Check https://example.com/product/123.',
        'Also [here](https://en.wikipedia.org/wiki/Python_(programming_language))',
        'Bold: **https://github.com/nodejs/node**!',
        'Discord angle: <https://store.epicgames.com/en-US/p/skull-and-bones--deluxe-edition>,',
        'Local ignored: http://127.0.0.1:3000/api http://localhost:8080/x http://192.168.50.182:11434/api'
      ].join(' ')

      expect(extractUrls(text)).toEqual([
        'https://example.com/product/123',
        'https://en.wikipedia.org/wiki/Python_(programming_language)',
        'https://github.com/nodejs/node',
        'https://store.epicgames.com/en-US/p/skull-and-bones--deluxe-edition'
      ])
    })
  })

  describe('normalizeUrl & groundedness', () => {
    test('ignores www., trailing slashes, fragments, and tracking params while preserving meaningful query params', () => {
      expect(normalizeUrl('https://www.Example.com/guide/tripods/?utm_source=searx&ref=123&fbclid=abc#top'))
        .toBe('example.com/guide/tripods')
      expect(normalizeUrl('https://example.com/search?q=tripod&utm_medium=social'))
        .toBe('example.com/search?q=tripod')
    })

    test('skips probing grounded URLs including stripped tracking params, [TOOL OBSERVATION], and canonicalized ASINs', async () => {
      const mockProbe = jest.fn()
      const messages = [
        { role: 'user', content: 'Look at https://www.example.com/item/1/?utm_source=share#details' },
        { role: 'user', content: '[TOOL OBSERVATION for "web_search"]:\n[SOURCE: JOILCAN Tripod (https://www.amazon.ca/JOILCAN-Tripod/dp/B0CP29LZWF/ref=sr_1_3?qid=123)]' }
      ]
      const draft = 'Both https://example.com/item/1 and https://www.amazon.com/dp/B0CP29LZWF look great.'
      const res = await verifyDraftUrls(draft, messages, { probeFn: mockProbe })
      expect(res.checked).toBe(0)
      expect(res.broken).toEqual([])
      expect(mockProbe).not.toHaveBeenCalled()
    })

    test('NEVER whitelists prior assistant hallucinations or [SYSTEM URL VERIFICATION] feedback messages', () => {
      const messages = [
        { role: 'assistant', content: 'Try https://www.amazon.com/dp/B0CJ9X8Y7Z' },
        { role: 'user', content: '[SYSTEM URL VERIFICATION: Broken URL: https://www.amazon.com/dp/B0CJ9X8Y7Z (ungrounded)]' },
        { role: 'user', content: '[SYSTEM COORDINATOR FEEDBACK: https://fake.test/nope]' }
      ]
      expect(collectGroundedUrls(messages).size).toBe(0)
    })

    test('extractProductId handles Amazon /dp/, /gp/product/, eBay /itm/, Walmart /ip/', () => {
      expect(extractProductId('https://www.amazon.com/Some-Slug/dp/B0C8LXL2Y4/ref=sr_1')).toBe('B0C8LXL2Y4')
      expect(extractProductId('https://www.amazon.com/gp/product/B0CP29LZWF')).toBe('B0CP29LZWF')
      expect(extractProductId('https://www.ebay.com/itm/123456789012')).toBe('123456789012')
      expect(extractProductId('https://example.com/blog/post')).toBeNull()
    })
  })

  describe('verifyDraftUrls policy', () => {
    test('allows bare domain homepages without probing while rejecting ungrounded 403/404 deep URLs', async () => {
      const mockProbe = jest.fn(async (url) => {
        if (url.includes('epicgames')) return { ok: false, status: 403, reason: 'HTTP 403 (unverified)' }
        if (url.includes('404')) return { ok: false, status: 404, reason: 'HTTP 404 (unverified)' }
        return { ok: true, status: 200 }
      })
      const draft = [
        'Home: https://store.epicgames.com/',
        'Fake Epic: https://store.epicgames.com/p/skull-and-bones-deluxe-edition',
        'Fake 404: https://example.com/404-page',
        'Real 200: https://example.com/real-page'
      ].join('\n')

      const res = await verifyDraftUrls(draft, [], { probeFn: mockProbe })
      expect(isBareHomepage('https://store.epicgames.com/')).toBe(true)
      expect(res.checked).toBe(3)
      expect(res.broken.map(b => b.url)).toEqual([
        'https://store.epicgames.com/p/skull-and-bones-deluxe-edition',
        'https://example.com/404-page'
      ])
    })
  })

  describe('probeUrl live HTTP behavior (local test server)', () => {
    let server
    let baseUrl

    beforeAll((done) => {
      server = http.createServer((req, res) => {
        if (req.url === '/ok') {
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end('<html><head><title>Real Product Page</title></head><body>OK</body></html>')
        } else if (req.url === '/head-blocked-get-ok') {
          if (req.method === 'HEAD') {
            res.writeHead(405)
            res.end()
          } else {
            res.writeHead(200, { 'Content-Type': 'text/html' })
            res.end('<html><head><title>Valid Page</title></head><body>OK</body></html>')
          }
        } else if (req.url === '/hard-404') {
          res.writeHead(404)
          res.end('Not Found')
        } else if (req.url === '/cloudflare-403') {
          res.writeHead(403)
          res.end('Forbidden')
        } else if (req.url === '/redirect-home') {
          res.writeHead(302, { Location: '/' })
          res.end()
        } else if (req.url === '/') {
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end('<html><head><title>Homepage</title></head></html>')
        } else if (req.url === '/redirect-404') {
          res.writeHead(302, { Location: '/page-not-found' })
          res.end()
        } else if (req.url === '/page-not-found') {
          res.writeHead(200, { 'Content-Type': 'text/html' })
          res.end('<html><head><title>Oops</title></head></html>')
        } else if (req.url === '/soft-404') {
          if (req.method === 'HEAD') {
            res.writeHead(405)
            res.end()
          } else {
            res.writeHead(200, { 'Content-Type': 'text/html' })
            res.end('<html><head><title>404 - Page Not Found</title></head><body>Missing</body></html>')
          }
        } else {
          res.writeHead(404)
          res.end()
        }
      })
      server.listen(0, '127.0.0.1', () => {
        baseUrl = `http://127.0.0.1:${server.address().port}`
        done()
      })
    })

    afterAll((done) => {
      server.close(done)
    })

    test('accepts real 200 and HEAD-405 -> GET-200 pages', async () => {
      expect((await probeUrl(`${baseUrl}/ok`)).ok).toBe(true)
      expect((await probeUrl(`${baseUrl}/head-blocked-get-ok`)).ok).toBe(true)
    })

    test('rejects hard 404, Cloudflare 403, redirect-to-homepage, redirect-to-error-path, and soft-404 title', async () => {
      expect((await probeUrl(`${baseUrl}/hard-404`)).ok).toBe(false)
      expect((await probeUrl(`${baseUrl}/cloudflare-403`)).ok).toBe(false)

      const redirHome = await probeUrl(`${baseUrl}/redirect-home`)
      expect(redirHome.ok).toBe(false)
      expect(redirHome.reason).toContain('homepage')

      const redirErr = await probeUrl(`${baseUrl}/redirect-404`)
      expect(redirErr.ok).toBe(false)
      expect(redirErr.reason).toContain('error page')

      const soft404 = await probeUrl(`${baseUrl}/soft-404`)
      expect(soft404.ok).toBe(false)
      expect(soft404.reason).toContain('soft 404')
    })
  })

  describe('scrubBrokenUrls', () => {
    test('cleanly removes markdown links, angle-bracketed links, and bare URLs without leaving broken syntax', () => {
      const broken = [{ url: 'https://fake.test/p/dead' }]
      const input = 'Buy [Skull & Bones](https://fake.test/p/dead), see <https://fake.test/p/dead>, or https://fake.test/p/dead.'
      const out = scrubBrokenUrls(input, broken)
      expect(out).toBe('Buy Skull & Bones *(unverified link removed)*, see *(unverified link removed)*, or *(unverified link removed)*.')
      expect(out).not.toContain('https://fake.test/p/dead')
      expect(out).not.toContain('](')
    })
  })

  describe('verifyPriceMatchesLinks', () => {
    test('passes in 0ms when quoted price matches the tool observation for that exact URL', async () => {
      const mockFetch = jest.fn()
      const messages = [
        {
          role: 'user',
          content: '[TOOL OBSERVATION for "web_search"]:\n[SOURCE: Walmart Mixer (https://www.walmart.com/ip/12345)]\nKitchenAid Artisan 5-qt on sale for $287.00\n\n---\n\n[SOURCE: Blog (https://blog.test/deals)]\nOld deal $199'
        }
      ]
      const draft = '- **KitchenAid Artisan 5-qt — $287** (https://www.walmart.com/ip/12345)'
      const res = await verifyPriceMatchesLinks(draft, messages, { fetchHtmlFn: mockFetch })
      expect(res.checked).toBe(0)
      expect(res.mismatches).toEqual([])
      expect(mockFetch).not.toHaveBeenCalled()
    })

    test('catches price mismatch when quoted price came from another source and live page has a different JSON-LD price', async () => {
      const mockFetch = jest.fn().mockResolvedValue({
        status: 200,
        html: '<html><script type="application/ld+json">{"@type":"Offer","price":"379.99"}</script><body>$379.99</body></html>'
      })
      const messages = [
        {
          role: 'user',
          content: '[TOOL OBSERVATION for "web_search"]:\n[SOURCE: Blog (https://blog.test/deals)]\nSaw it for $287!\n\n---\n\n[SOURCE: Walmart (https://www.walmart.com/ip/12345)]\nKitchenAid Artisan 5-qt'
        }
      ]
      const draft = '- **KitchenAid Artisan 5-qt — $287** (https://www.walmart.com/ip/12345)'
      const res = await verifyPriceMatchesLinks(draft, messages, { fetchHtmlFn: mockFetch })
      expect(res.checked).toBe(1)
      expect(res.mismatches).toHaveLength(1)
      expect(res.mismatches[0].reason).toContain('$287')
      expect(res.mismatches[0].reason).toContain('$379.99')
    })

    test('catches multi-line sub-bullet (price on line 1, URL on line 2) and bot-walled ungrounded price', async () => {
      const mockFetch = jest.fn().mockResolvedValue({ status: 403, html: '' })
      const messages = [
        {
          role: 'user',
          content: '[TOOL OBSERVATION for "web_search"]:\n[SOURCE: Deal Blog (https://deals.test/roundup)]\nKitchenAid $287\n\n---\n\n[SOURCE: Walmart (https://www.walmart.com/ip/99999)]\nKitchenAid Artisan 5-Qt'
        }
      ]
      const draft = '- **KitchenAid Artisan 5-Qt — $287**\n  - https://www.walmart.com/ip/99999'
      const res = await verifyPriceMatchesLinks(draft, messages, { fetchHtmlFn: mockFetch })
      expect(res.checked).toBe(1)
      expect(res.mismatches).toHaveLength(1)
      expect(res.mismatches[0].reason).toContain('HTTP 403')
    })

    test('allows bot-walled URL when assistant explicitly caveats the price is unverified', async () => {
      const mockFetch = jest.fn().mockResolvedValue({ status: 403, html: '' })
      const draft = '- **KitchenAid Artisan 5-Qt — $287 (unverified, bot-walled)** https://www.walmart.com/ip/99999'
      const res = await verifyPriceMatchesLinks(draft, [], { fetchHtmlFn: mockFetch })
      expect(res.mismatches).toEqual([])
    })
  })

  describe('isMissingProductLinks', () => {
    test('flags web-researched shopping/deal reply that quotes concrete prices with 0 URLs', () => {
      const draft = 'Amazon: KitchenAid Artisan 5-Qt — $279.99 limited time deal. Cheapest verified price right now.'
      expect(isMissingProductLinks(draft, [{ name: 'browse_page' }])).toBe(true)
      expect(isMissingProductLinks(`${draft} https://www.amazon.com/dp/B00005UP2P`, [{ name: 'browse_page' }])).toBe(false)
      expect(isMissingProductLinks(draft, [])).toBe(false)
      expect(isMissingProductLinks('It is 72 degrees and sunny today.', [{ name: 'web_search' }])).toBe(false)
    })
  })
})
