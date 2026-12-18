import { normalizeDisplayMetadata, normalizeLyricsMetadata } from "../../src/lyrics.ts";

type Artist = "Artist" | "ArtistVEVO" | "Uploader";

type Title =
  | "Song"
  | "Artist - Song"
  | "Song (Official Video) | Artist"
  | "Artist - Song (Official Video) | Artist"
  | "Artist - Song (Official Video)"
  | "[MV] Artist - Song";

let normalizedArtist = "Artist";
let normalizedTitle = "Song";
let stable = true;
let displayMatches = true;

export const normalize = (inputArtist: Artist, inputTitle: Title) => {
  const once = normalizeLyricsMetadata({ artist: inputArtist, title: inputTitle });
  const twice = normalizeLyricsMetadata({ artist: once.artist, title: once.title });
  const display = normalizeDisplayMetadata({ artist: inputArtist, title: inputTitle });
  normalizedArtist = once.artist;
  normalizedTitle = once.title;
  stable = once.artist === twice.artist && once.title === twice.title;
  displayMatches = once.artist === display.artist && once.title === display.title;
};

export const normalizedMetadataIsIdempotent = () => stable;

export const displayMetadataMatchesLyricsMetadata = () => displayMatches;

export const normalizedFieldsAreTrimmed = () =>
  normalizedArtist === normalizedArtist.trim() && normalizedTitle === normalizedTitle.trim();

export const normalizedFieldsAreNonEmpty = () =>
  normalizedArtist.length > 0 && normalizedTitle.length > 0;
