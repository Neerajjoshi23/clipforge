class AppError(Exception):
    def __init__(
        self, code: str, message: str, status: int = 400, *, transient: bool = False
    ):
        super().__init__(message)
        self.code = code
        self.message = message
        self.status = status
        self.transient = transient

    def detail(self) -> dict[str, str]:
        return {"code": self.code, "message": self.message}
