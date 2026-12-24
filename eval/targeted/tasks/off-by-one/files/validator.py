from config import DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE
def validate_page_size(n):
    n = int(n) if n is not None else DEFAULT_PAGE_SIZE
    return max(1, min(n, MAX_PAGE_SIZE))
