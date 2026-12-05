jest.mock('axios')
jest.mock('../util/ollama', () => ({
  queryOllama: jest.fn()
}))
jest.mock('../logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn()
}))

const axios = require('axios')
const { queryOllama } = require('../util/ollama')
const lyricsService = require('../util/LyricsService')

describe('LyricsService', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    lyricsService.cache.clear()
    jest.spyOn(lyricsService, 'getCachedLyrics').mockReturnValue(null)
    jest.spyOn(lyricsService, 'saveToCache').mockImplementation(() => {})
    queryOllama.mockResolvedValue({ response: '' })
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('fetches lyrics from LRCLIB first and formats via AI', async () => {
    axios.get.mockResolvedValueOnce({
      status: 200,
      data: [
        {
          artistName: 'Mannie Fresh',
          trackName: 'Real Big',
          plainLyrics: 'House real-big,\nCars real-big'
        }
      ]
    })
    queryOllama.mockResolvedValueOnce({
      response: '**Chorus**\nHouse real-big,\nCars real-big\n\n**Verse 1**\nKing of the hood'
    })

    const lyrics = await lyricsService.fetchLyrics('Mannie Fresh - Real Big (Closed Captioned)', 'MannieFreshVEVO')
    expect(lyrics).toBe('**Chorus**\nHouse real-big,\nCars real-big\n\n**Verse 1**\nKing of the hood')
    expect(axios.get).toHaveBeenCalledWith(
      'https://lrclib.net/api/search',
      expect.objectContaining({ params: { q: 'Mannie Fresh - Real Big' } })
    )
    expect(queryOllama).toHaveBeenCalled()
  })

  test('falls back to lyrics.ovh when LRCLIB returns no matches', async () => {
    axios.get
      .mockResolvedValueOnce({ status: 200, data: [] }) // LRCLIB empty
      .mockResolvedValueOnce({ status: 200, data: { lyrics: 'Fallback ovh lyrics' } }) // lyrics.ovh

    const lyrics = await lyricsService.fetchLyrics('Mannie Fresh - Real Big', 'MannieFreshVEVO')
    expect(lyrics).toBe('Fallback ovh lyrics')
    expect(axios.get).toHaveBeenCalledWith(
      'https://api.lyrics.ovh/v1/Mannie%20Fresh/Real%20Big',
      expect.any(Object)
    )
  })

  test('falls back to Bing when DuckDuckGo returns 202 bot challenge containing domain in query', async () => {
    axios.get
      .mockResolvedValueOnce({
        status: 202,
        data: '<input value="Real Big site:azlyrics.com">'
      })
      .mockResolvedValueOnce({
        status: 200,
        data: '<a href="https://www.azlyrics.com/lyrics/manniefresh/realbig.html">AZ</a>'
      })

    const url = await lyricsService.findUrlViaGoogle('Real Big', 'azlyrics.com')
    expect(url).toBe('https://www.azlyrics.com/lyrics/manniefresh/realbig.html')
  })

  test('deduplicates concurrent fetchLyrics calls for the same track and disables thinking mode', async () => {
    axios.get.mockResolvedValueOnce({
      status: 200,
      data: [
        {
          artistName: 'Staind',
          trackName: 'Ghosts',
          plainLyrics: 'Line 1\nLine 2'
        }
      ]
    })
    queryOllama.mockResolvedValueOnce({
      response: '**Verse 1**\nAll these ghosts that haunt me in the night\nStill waiting for the morning light'
    })

    const [r1, r2] = await Promise.all([
      lyricsService.fetchLyrics('Staind - Ghosts (Official Music Video)', 'Staind'),
      lyricsService.fetchLyrics('Staind - Ghosts (Official Music Video)', 'Staind')
    ])

    expect(r1).toBe('**Verse 1**\nAll these ghosts that haunt me in the night\nStill waiting for the morning light')
    expect(r2).toBe(r1)
    expect(axios.get).toHaveBeenCalledTimes(1)
    expect(queryOllama).toHaveBeenCalledTimes(1)
    expect(queryOllama).toHaveBeenCalledWith('/api/generate', expect.objectContaining({ think: false }), 0)
  })
})
