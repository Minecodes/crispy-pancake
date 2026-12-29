/**
 * Filter's Options user can choose from
 */
export type FilterOption = {
  readonly label: string;
  readonly value: string;
};

/**
 * Every currently implemented FilterType
 */
export enum FilterTypes {
  TextInput = 'Text',
  Picker = 'Picker',
  CheckboxGroup = 'Checkbox',
  Switch = 'Switch',
  ExcludableCheckboxGroup = 'XCheckbox',
  MultiText = 'MultiText',
}

type FilterValueMap = {
  [FilterTypes.TextInput]: string;
  [FilterTypes.Picker]: string;
  [FilterTypes.Switch]: boolean;
  [FilterTypes.CheckboxGroup]: string[];
  [FilterTypes.ExcludableCheckboxGroup]: {
    /** Checkboxes marked as included */
    include?: string[];
    /** Checkboxes marked as excluded */
    exclude?: string[];
  };
  [FilterTypes.MultiText]: string[];
};

type WithOptions =
  | FilterTypes.Picker
  | FilterTypes.CheckboxGroup
  | FilterTypes.ExcludableCheckboxGroup;

type OptionsOf<T extends FilterTypes> = T extends WithOptions
  ? { options: readonly FilterOption[] }
  : object;

type AutocompleteFilterTypes = FilterTypes.TextInput | FilterTypes.MultiText;

type AutocompleteOf<T extends FilterTypes> = T extends AutocompleteFilterTypes
  ? { autocomplete?: boolean }
  : object;

export type Filters = Record<string, Filter<FilterTypes>>;

export type Filter<T extends FilterTypes = FilterTypes> = T extends FilterTypes
  ? {
      label: string;
      type: T;
      value: FilterValueMap[T];
    } & OptionsOf<T> &
      AutocompleteOf<T>
  : never;

export type FilterToValues<
  FilterObject extends Record<string, { type: FilterTypes }> | undefined,
> = FilterObject extends undefined
  ? undefined
  : {
      [SingleFilter in keyof FilterObject]: FilterValueWithType<
        FilterType<NonNullable<FilterObject>[SingleFilter]>
      >;
    };

export type ValueOfFilter<T extends FilterTypes> = FilterValueMap[T];

export type FilterType<T extends { type: unknown }> = T extends {
  type: infer K;
}
  ? K extends FilterTypes
    ? K
    : never
  : never;

export type FilterValueWithType<T extends FilterTypes> = {
  type: T;
  value: ValueOfFilter<T>;
};

export type AnyFilterValue = ValueOfFilter<FilterTypes>;
