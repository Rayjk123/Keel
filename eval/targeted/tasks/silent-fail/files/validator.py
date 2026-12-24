import schema
from errors import ValidationError

def validate(record_dict):
    for field in schema.required_fields():
        if field not in record_dict:
            raise ValidationError(f"missing required field: {field}")
    return True
