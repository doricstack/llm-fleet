"""Gemini Standard paid-tier token prices and their published effective dates."""

from datetime import date
import re
from typing import Any

from readers.rate_cards import RateError, clean, number


FEATURES = {"Input price": "input", "Output price (including thinking tokens)": "output",
            "Context caching price": "cacheRead"}
MONTHS = ("January", "February", "March", "April", "May", "June", "July",
          "August", "September", "October", "November", "December")
PRICE = re.compile(r"\$(\d+(?:\.\d+)?)(?: \(text / image / video / audio\)"
                   r"| (through|starting) ([A-Za-z]+) (\d{1,2}), (\d{4}))?\.?")
PERIOD = tuple[str | None, str | None]


def _table(source: str, model: str) -> str:
    sections = re.split(r"(?=^#{1,2} )", source, flags=re.M)
    matches = [part for part in sections
               if re.search(r'{%\s*id="' + re.escape(model) + r'"\s*%}', part.partition("\n")[0])]
    if len(matches) != 1:
        raise RateError(f"{model} has no unique section on the card")
    tabs = re.split(r'^[ \t]*{%\s*tab title="([^"]+)"\s*%}[ \t]*$', matches[0], flags=re.M)
    standard = [body for name, body in zip(tabs[1::2], tabs[2::2]) if name == "Standard"]
    if len(standard) != 1 or "{% /tab %}" not in standard[0]:
        raise RateError(f"{model} has no unique Standard tab")
    body = standard[0].partition("{% /tab %}")[0]
    tables = re.findall(r"{% table %}(.*?){% /table %}", body, flags=re.S)
    if len(tables) != 1:
        raise RateError(f"{model} Standard pricing table changed shape")
    return tables[0]


def _cell_prices(cell: str, model: str, feature: str) -> dict[PERIOD, float]:
    result: dict[PERIOD, float] = {}
    for raw in cell.splitlines():
        line = raw.strip()
        if not line:
            continue
        if feature == "Context caching price" and re.fullmatch(
                r"\$\d+(?:\.\d+)?\s*/\s*1,000,000 tokens per hour \(storage price\).*", line):
            continue
        match = PRICE.fullmatch(line)
        if not match:
            raise RateError(f"{model}: {feature} has an unrecognized paid price")
        price, when, month, day, year = match.groups()
        start = end = None
        if when:
            try:
                stamp = date(int(year), MONTHS.index(month) + 1, int(day)).isoformat()
            except ValueError as exc:
                raise RateError(f"{model}: {feature} has an invalid effective date") from exc
            if when == "through":
                end = stamp
            else:
                start = stamp
        if (start, end) in result:
            raise RateError(f"{model}: {feature} has duplicate paid prices")
        result[start, end] = number(price)
    if not result:
        raise RateError(f"{model}: {feature} has no per-token paid price")
    return result


def schedule(source: str, model: str) -> list[dict[str, Any]]:
    """Read the model's Standard tab and keep future changes for an offline read."""
    table = _table(clean(source).replace("\r\n", "\n"), model)
    rows = re.split(r"^[ \t]*---[ \t]*$", table, flags=re.M)
    cells = [re.split(r"^[ \t]*\* ", row, flags=re.M)[1:] for row in rows]
    header = [title.strip() for title in cells[0]]
    if header != ["Feature", "Free Tier", "Paid Tier, per 1M tokens in USD"]:
        raise RateError(f"{model}: the Standard Paid Tier column moved")
    fields: dict[str, dict[PERIOD, float]] = {}
    for row in cells[1:]:
        feature = row[0].strip() if row else ""
        if feature not in FEATURES:
            continue
        key = FEATURES[feature]
        if len(row) != len(header) or key in fields:
            raise RateError(f"{model}: {feature} row changed shape")
        fields[key] = _cell_prices(row[2], model, feature)
    periods: dict[PERIOD, None] = {}
    for feature, key in FEATURES.items():
        if key not in fields:
            raise RateError(f"{model}: {feature} is missing")
        for period in fields[key]:
            periods[period] = None
    undated = (None, None)
    if len(periods) > 1:
        periods.pop(undated, None)
    result = []
    for start, end in periods:
        rates = {}
        for feature, key in FEATURES.items():
            prices = fields[key]
            if set(prices) == {undated}:
                rates[key] = prices[undated]
            elif set(prices) == periods.keys():
                rates[key] = prices[start, end]
            else:
                raise RateError(f"{model}: {feature} effective dates disagree")
        result.append({"from": start, "through": end, "rates": rates})
    return result


def validated(periods: Any, model: str) -> list[tuple[date, date, dict[str, float]]]:
    """Validate all periods independently of the date of the next request."""
    found = []
    if not isinstance(periods, list) or not periods:
        raise RateError(f"{model}: invalid price schedule")
    for period in periods:
        try:
            start = period["from"]
            end = period["through"]
            starts = date.fromisoformat(start) if start is not None else date.min
            ends = date.fromisoformat(end) if end is not None else date.max
            rates = {key: number(period["rates"][key]) for key in FEATURES.values()}
        except (KeyError, TypeError, ValueError) as exc:
            raise RateError(f"{model}: invalid price schedule") from exc
        if ends < starts:
            raise RateError(f"{model}: reversed price period")
        found.append((starts, ends, rates))
    found.sort(key=lambda row: row[0])
    for previous, current in zip(found, found[1:]):
        if previous[1] >= current[0]:
            raise RateError(f"{model}: overlapping price periods")
    return found


def select(periods: Any, applied_on: date, model: str = "Gemini") -> dict[str, float]:
    """The published price for this date, or a named refusal."""
    found = [rates for starts, ends, rates in validated(periods, model) if starts <= applied_on <= ends]
    if len(found) != 1:
        raise RateError(f"{model}: no unique paid price on {applied_on.isoformat()}")
    return found[0]
