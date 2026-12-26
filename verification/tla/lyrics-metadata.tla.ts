import { normalizeLyricsMetadata } from "../../src/lyrics.ts";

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

export const normalize = (inputArtist: Artist, inputTitle: Title) => {
  const once = normalizeLyricsMetadata({ artist: inputArtist, title: inputTitle });
  const twice = normalizeLyricsMetadata({ artist: once.artist, title: once.title });
  normalizedArtist = once.artist;
  normalizedTitle = once.title;
  stable = once.artist === twice.artist && once.title === twice.title;
};

export const normalizedMetadataIsIdempotent = () => stable;

export const normalizedFieldsAreTrimmed = () =>
  normalizedArtist === normalizedArtist.trim() && normalizedTitle === normalizedTitle.trim();

export const normalizedFieldsAreNonEmpty = () =>
  normalizedArtist.length > 0 && normalizedTitle.length > 0;
