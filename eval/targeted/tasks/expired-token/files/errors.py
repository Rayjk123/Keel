class AuthError(Exception): pass
class ExpiredTokenError(AuthError): pass
class InvalidTokenError(AuthError): pass
class NetworkError(Exception): pass
