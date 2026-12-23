jest.mock('axios', () => ({
  get: jest.fn()
}))
jest.mock('../util/ollama', () => ({
  queryOllama: jest.fn()
}))
jest.mock('../util/StateStore', () => ({
  get: jest.fn()
}))

const axios = require('axios')
const { queryOllama } = require('../util/ollama')
const stateStore = require('../util/StateStore')
const fetchLolPatch = require('../util/actions/fetch_lol_patch')

const SAMPLE_INDEX_HTML = `
  <html><body>
    <a href="/en-us/news/game-updates/league-of-legends-patch-26-24-notes">Patch 26.24</a>
    <a href="/en-us/news/game-updates/league-of-legends-patch-26-23-notes">Patch 26.23</a>
  </body></html>
`

const SAMPLE_PAGE_HTML = `
  <html><head>
    <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
      props: {
        pageProps: {
          page: {
            title: 'League of Legends Patch 26.24 Notes',
            displayedPublishDate: '2026-12-08T19:00:00Z',
            metaImage: { url: 'https://cmsassets.rgpub.io/sanity/images/patch-26-24.jpg' },
            blades: [
              {
                type: 'patchNotesRichText',
                richText: {
                  body: '<h2>Patch Highlights</h2><p>Santa Yorick and Snow Day Volibear will be available December 9, 2026.</p><h2>Champions</h2><h3>Vayne</h3><ul><li>Q bonus AD ratio increased from 75% to 85%.</li></ul><h3>Briar</h3><ul><li>W heal reduced slightly at early ranks.</li></ul>'
                }
              }
            ]
          }
        }
      }
    })}</script>
  </head><body></body></html>
`

describe('fetch_lol_patch action', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('parseLatestPatchFromIndex extracts latest official patch and URL', () => {
    const res = fetchLolPatch.parseLatestPatchFromIndex(SAMPLE_INDEX_HTML)
    expect(res).toEqual({
      patch: '26.24',
      url: 'https://www.leagueoflegends.com/en-us/news/game-updates/league-of-legends-patch-26-24-notes/'
    })
  })

  test('skips page fetch and LLM when official patch matches baseline', async () => {
    stateStore.get.mockReturnValue('26.24')
    axios.get.mockResolvedValueOnce({ data: SAMPLE_INDEX_HTML })

    const res = await fetchLolPatch.execute(null, null, { baseline_key: 'lol_patch_baseline' })
    expect(res.success).toBe(true)
    expect(res.patch).toBe('26.24')
    expect(res.hasChanged).toBe(false)
    expect(axios.get).toHaveBeenCalledTimes(1)
    expect(queryOllama).not.toHaveBeenCalled()
  })

  test('fetches official patch page and summarizes when patch changed', async () => {
    stateStore.get.mockReturnValue('26.23')
    axios.get
      .mockResolvedValueOnce({ data: SAMPLE_INDEX_HTML })
      .mockResolvedValueOnce({ data: SAMPLE_PAGE_HTML })

    queryOllama.mockResolvedValueOnce({
      message: {
        content: '**Highlights**\n• Final balance patch of 2026.\n\n**Champion Buffs**\n• **Vayne** — Q bonus AD ratio increased to 85%.\n\n**Champion Nerfs**\n• **Briar** — W early heal reduced.'
      }
    })

    const res = await fetchLolPatch.execute(null, null, { baseline_key: 'lol_patch_baseline' })
    expect(res.success).toBe(true)
    expect(res.patch).toBe('26.24')
    expect(res.hasChanged).toBe(true)
    expect(res.title).toBe('League of Legends Patch 26.24 Notes')
    expect(res.image).toBe('https://cmsassets.rgpub.io/sanity/images/patch-26-24.jpg')
    expect(res.summary).toContain('📅 **Patch Live:** Dec 9, 2026')
    expect(res.summary).toContain('Champion Buffs')
    expect(res.summary).toContain('https://www.leagueoflegends.com/en-us/news/game-updates/league-of-legends-patch-26-24-notes/')
    expect(axios.get).toHaveBeenCalledTimes(2)
    expect(queryOllama).toHaveBeenCalledTimes(1)
  })
})
