import { FilterOption, FilterToValues, Filters } from '@libs/filterInputs';

export namespace Plugin {
  export type TextSetting = {
    value: string;
    label: string;
    type?: 'Text';
  };

  export type SwitchSetting = {
    value: boolean;
    label: string;
    type: 'Switch';
  };

  export type SelectOption = {
    label: string;
    value: string;
  };

  export type SelectSetting = {
    value: string;
    label: string;
    type: 'Select';
    options: SelectOption[];
  };

  export type CheckboxOption = {
    label: string;
    value: string;
  };

  export type CheckboxGroupSetting = {
    value: string[];
    label: string;
    type: 'CheckboxGroup';
    options: CheckboxOption[];
  };

  export type PluginSetting =
    TextSetting | SwitchSetting | SelectSetting | CheckboxGroupSetting;

  export type PluginSettings = Record<string, PluginSetting>;

  export type ChapterItem = {
    name: string;
    path: string;
    releaseTime?: string | null;
    chapterNumber?: number;
    page?: string;
    scanlator?: string | string[];
  };

  export type NovelItem = {
    name: string;
    path: string;
    cover?: string;
  };

  export type SourceNovel = {
    genres?: string;
    summary?: string;
    author?: string;
    artist?: string;
    status?: string;
    rating?: number;
    ratingCount?: number;
    info?: { label: string; value: string }[];
    chapters?: ChapterItem[];
  } & NovelItem;

  export type SourcePage = {
    chapters: ChapterItem[];
  };

  export type PopularNovelsOptions<
    Q extends Filters | undefined = Filters | undefined,
  > = {
    showLatestNovels?: boolean;
    filters: Q extends undefined ? undefined : FilterToValues<Q>;
  };

  export type PluginItem = {
    id: string;
    name: string;
    version: string;
    icon: string;
    site: string;
  };

  export type ImageRequestInit = {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
  };

  export type PluginBase = {
    id: string;
    name: string;
    icon: string;
    customJS?: string;
    customCSS?: string;
    site: string;
    imageRequestInit?: ImageRequestInit;
    filters?: Filters;
    pluginSettings?: PluginSettings;
    version: string;
    webStorageUtilized?: boolean;
    popularNovels(
      pageNo: number,
      options: PopularNovelsOptions<Filters>,
    ): Promise<NovelItem[]>;
    parseNovel(novelPath: string): Promise<SourceNovel>;
    parseChapter(chapterPath: string): Promise<string>;
    searchNovels(searchTerm: string, pageNo: number): Promise<NovelItem[]>;
    getFilterSuggestions?(
      filterKey: string,
      query: string,
    ): Promise<FilterOption[]>;
    resolveUrl?(path: string, isNovel?: boolean): string;
  };

  export type PagePlugin = {
    parseNovel(
      novelPath: string,
    ): Promise<SourceNovel & { totalPages: number }>;
    parsePage(novelPath: string, page: string): Promise<SourcePage>;
  } & PluginBase;
}
