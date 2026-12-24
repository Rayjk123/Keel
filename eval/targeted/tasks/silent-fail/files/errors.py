class ImportError(Exception): pass
class ParseError(ImportError): pass
class ValidationError(ImportError): pass
class TransformError(ImportError): pass
